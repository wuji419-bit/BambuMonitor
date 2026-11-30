const { createHash, randomBytes } = require('node:crypto');
const { isIP } = require('node:net');
const {
  aggregateDeviceRecords,
  normalizeSerial,
  toPublicAggregatedDevice,
} = require('../core/device-aggregation.cjs');

const DEFAULT_REFRESH_CONCURRENCY = 3;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function clone(value) {
  return structuredClone(value);
}

function text(value) {
  return String(value ?? '').trim();
}

function printerAddress(value) {
  const host = text(value).toLowerCase();
  if (isIP(host)) return host.includes('%') ? '' : host;
  if (/^(?:\d+\.){3}\d+$/.test(host)) return '';
  return host.length <= 253 && host.includes('.') && host.split('.').every((part) => HOST_LABEL.test(part)) ? host : '';
}

function addressSerial(value) {
  const serialNumber = text(value).toUpperCase();
  return /^[A-Z0-9_-]+$/.test(serialNumber) ? serialNumber : '';
}

function isInvalidAccountError(error) {
  return error?.tokenInvalid === true || error?.status === 401 || error?.status === 403;
}

async function runBounded(items, limit, worker) {
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        await worker(items[index]);
      }
    },
  );
  await Promise.all(workers);
}

function createAccountRuntime({
  accountStore,
  deviceCredentialStore,
  cloud,
  scan,
  refreshConcurrency = DEFAULT_REFRESH_CONCURRENCY,
} = {}) {
  if (!accountStore || typeof accountStore.listAccounts !== 'function'
    || typeof accountStore.getPrivateAccounts !== 'function') {
    throw new TypeError('Account runtime requires an account store');
  }
  if (!cloud || typeof cloud.listDevices !== 'function') {
    throw new TypeError('Account runtime requires a cloud client');
  }
  if (typeof scan !== 'function') {
    throw new TypeError('Account runtime requires a LAN scanner');
  }

  const inventories = new Map();
  const accountStates = new Map();
  const localPrinters = new Map();
  const discoveryClaims = new Map();
  let currentDiscoveryClaims = new Map();
  const credentialStore = deviceCredentialStore || {
    entries: () => [],
    get: () => null,
    update: () => null,
  };
  for (const [serialNumber, credentials] of credentialStore.entries?.() || []) {
    const normalizedSerial = addressSerial(serialNumber);
    const ip = printerAddress(credentials?.ip);
    const retiredIps = new Set((credentials?.retiredIps || []).map(printerAddress).filter(Boolean));
    if (normalizedSerial && (ip || retiredIps.size)) localPrinters.set(normalizedSerial, { ip, retiredIps, saved: true });
  }
  let records = new Map();
  let mutationQueue = Promise.resolve();

  function enqueueMutation(operation) {
    const result = mutationQueue.then(operation, operation);
    mutationQueue = result.catch(() => {});
    return result;
  }

  function synchronizeAccountStates() {
    const accountIds = new Set(accountStore.listAccounts().map(({ accountId }) => accountId));
    for (const accountId of accountStates.keys()) {
      if (!accountIds.has(accountId)) accountStates.delete(accountId);
    }
    for (const accountId of accountIds) {
      if (!accountStates.has(accountId)) {
        accountStates.set(accountId, { accountId, status: 'idle' });
      }
    }
  }

  function aggregateRecords() {
    const currentAccounts = new Map(
      accountStore.getPrivateAccounts().map((account) => [account.accountId, account]),
    );
    const aggregateInputs = [];
    for (const [accountId, inventory] of inventories) {
      const account = currentAccounts.get(accountId);
      if (!account) continue;
      aggregateInputs.push({ account, devices: inventory.devices });
    }

    return aggregateDeviceRecords(aggregateInputs);
  }

  function rebuildRecords(aggregated = aggregateRecords()) {
    const nextRecords = new Map();
    for (const record of aggregated) {
      const local = localPrinters.get(record.serialNumber);
      delete record.device.ip;
      if (local?.ip && !claimedByDifferentDevice(record.serialNumber, local.ip)) record.device.ip = local.ip;
      record.device.hasLocalAddress = Boolean(record.device.ip);
      const previous = records.get(record.serialNumber);
      const code = cameraAccessCode(record);
      if (record.device.ip && code) {
        const sameEndpoint = previous?.device.ip === record.device.ip && cameraAccessCode(previous) === code;
        record.cameraEndpointRevision = sameEndpoint ? previous.cameraEndpointRevision : randomBytes(32).toString('hex');
      }
      nextRecords.set(record.serialNumber, record);
    }
    records = nextRecords;
  }

  function publicAccountStates() {
    synchronizeAccountStates();
    return accountStore.listAccounts().map(({ accountId }) => ({
      ...(accountStates.get(accountId) || { accountId, status: 'idle' }),
    }));
  }

  function snapshot() {
    return clone({
      accounts: accountStore.listAccounts(),
      accountStates: publicAccountStates(),
      devices: [...records.values()].map((record) => ({
        ...toPublicAggregatedDevice(record),
        ...(record.cameraEndpointRevision ? { cameraEndpointRevision: record.cameraEndpointRevision } : {}),
      })),
    });
  }

  async function refreshAccount(account) {
    accountStates.set(account.accountId, { accountId: account.accountId, status: 'refreshing' });
    try {
      const result = await cloud.listDevices(account.accessToken);
      if (!result?.success || !Array.isArray(result.devices)) {
        throw new Error('Unable to refresh Bambu account');
      }

      if (text(result.username) && text(result.username) !== text(account.username)) {
        accountStore.reauthenticateAccount(account.accountId, { username: text(result.username) });
      }
      const devices = result.devices.map((device) => {
        const serialNumber = normalizeSerial(device?.id ?? device?.dev_id);
        const cached = serialNumber ? credentialStore.get?.(serialNumber) : null;
        const accessCode = text(device?.accessCode ?? device?.dev_access_code) || text(cached?.accessCode);
        if (serialNumber && accessCode && accessCode !== text(cached?.accessCode)) {
          try { credentialStore.update?.(serialNumber, { accessCode }); } catch { /* cache is best effort */ }
        }
        return accessCode ? { ...device, accessCode } : { ...device };
      });
      inventories.set(account.accountId, { devices: clone(devices) });
      accountStates.set(account.accountId, { accountId: account.accountId, status: 'connected' });
    } catch (error) {
      accountStates.set(account.accountId, {
        accountId: account.accountId,
        status: isInvalidAccountError(error) ? 'invalid' : 'error',
      });
    }
  }

  function claimedByDifferentDevice(serialNumber, ip, observations = currentDiscoveryClaims) {
    const claims = observations.get(ip);
    return Boolean(claims && (claims.size > 1 || !claims.has(serialNumber)));
  }

  function rememberAddress(serialNumber, ip, discovered = false) {
    const current = localPrinters.get(serialNumber);
    if (current?.ip === ip && current.saved) return true;
    const retiredIps = new Set(current?.retiredIps);
    if (discovered && current?.ip && current.ip !== ip) retiredIps.add(current.ip);
    retiredIps.delete(ip);
    const address = { ip, retiredIps, saved: false };
    localPrinters.set(serialNumber, address);
    try {
      credentialStore.update?.(serialNumber, { ip, retiredIps: [...retiredIps] });
      address.saved = true;
    } catch { /* Keep the current in-memory address and retry at the next discovery. */ }
    return address.saved;
  }

  async function refreshLanPrinters(aggregated) {
    let printers;
    try { printers = await scan(); } catch { return; }
    if (!Array.isArray(printers)) return;
    const candidates = new Map();
    const claims = new Map();
    for (const printer of printers) {
      const serialNumber = addressSerial(printer?.serial ?? printer?.serialNumber);
      const ip = printerAddress(printer?.ip);
      if (!serialNumber || !isIP(ip)) continue;
      if (!candidates.has(serialNumber)) candidates.set(serialNumber, new Set());
      if (!claims.has(ip)) claims.set(ip, new Set());
      candidates.get(serialNumber).add(ip);
      claims.get(ip).add(serialNumber);
    }
    currentDiscoveryClaims = claims;
    for (const [ip, serials] of claims) discoveryClaims.set(ip, serials);

    for (const { serialNumber } of aggregated) {
      const addresses = candidates.get(serialNumber);
      const current = localPrinters.get(serialNumber);
      if (addresses?.size === 1) {
        const [address] = addresses;
        if (!claimedByDifferentDevice(serialNumber, address)) {
          rememberAddress(serialNumber, address, true);
          continue;
        }
      }
      const previousClaims = current?.ip && claims.get(current.ip);
      if (previousClaims?.size === 1 && !previousClaims.has(serialNumber)) rememberAddress(serialNumber, '', true);
      else if (current && !current.saved) rememberAddress(serialNumber, current.ip);
    }
  }

  function updateDeviceAddress({ serialNumber: requestSerial, ip: requestedIp } = {}) {
    return enqueueMutation(() => {
      const serialNumber = addressSerial(requestSerial);
      if (!records.has(serialNumber)) return { success: false, error: '未找到已绑定的打印机' };
      const ip = printerAddress(requestedIp);
      if (!ip) return { success: false, error: '请输入有效的打印机地址' };
      if (claimedByDifferentDevice(serialNumber, ip)) {
        return { success: false, error: '此地址已失效或属于其他设备，请确认打印机当前地址' };
      }
      const saved = rememberAddress(serialNumber, ip);
      rebuildRecords();
      return {
        success: true,
        snapshot: snapshot(),
        ...(!saved ? { message: '地址已生效，暂未保存到本机' } : {}),
      };
    });
  }

  async function performRefreshAccounts({ accountId } = {}) {
    const normalizedAccountId = text(accountId);
    const storedAccounts = accountStore.getPrivateAccounts();
    const accounts = normalizedAccountId
      ? storedAccounts.filter((account) => account.accountId === normalizedAccountId)
      : storedAccounts;
    if (normalizedAccountId && accounts.length === 0) {
      throw new Error('Bambu account not found');
    }
    synchronizeAccountStates();
    await runBounded(accounts, refreshConcurrency, refreshAccount);
    const aggregated = aggregateRecords();
    await refreshLanPrinters(aggregated);
    rebuildRecords(aggregated);
    return snapshot();
  }

  function refreshAccounts(options = {}) {
    return enqueueMutation(() => performRefreshAccounts(options));
  }

  function publicLoginFailure(result) {
    return {
      success: false,
      ...(result?.needVerifyCode === true ? { needVerifyCode: true } : {}),
      ...(result?.needTfa === true ? { needTfa: true } : {}),
      ...(result?.codeExpired === true ? { codeExpired: true } : {}),
      ...(text(result?.message) ? { message: text(result.message) } : {}),
      ...(text(result?.error) ? { error: text(result.error) } : {}),
    };
  }

  async function completeLogin({ account, remark, hasRemark, loginResult }) {
    if (!loginResult?.success || !text(loginResult.accessToken)) {
      return publicLoginFailure(loginResult);
    }
    const publicAccount = accountStore.addAccount({
      account: text(account),
      accessToken: text(loginResult.accessToken),
      username: '',
      ...(hasRemark ? { remark } : {}),
    });
    const nextSnapshot = await performRefreshAccounts();
    return {
      success: true,
      account: nextSnapshot.accounts.find(({ accountId }) => accountId === publicAccount.accountId),
      snapshot: nextSnapshot,
    };
  }

  async function performPasswordLogin(payload = {}) {
    const account = text(payload.account);
    const loginResult = await cloud.loginPassword({
      account,
      password: payload.password,
    });
    return completeLogin({
      account,
      remark: payload.remark,
      hasRemark: Object.hasOwn(payload, 'remark'),
      loginResult,
    });
  }

  function loginPassword(payload = {}) {
    return enqueueMutation(() => performPasswordLogin(payload));
  }

  async function requestVerifyCode(payload = {}) {
    if (typeof cloud.requestVerifyCode !== 'function') {
      return { success: false, error: 'Verification code login is unavailable' };
    }
    const savedAccount = text(payload.accountId)
      ? accountStore.getPrivateAccount(text(payload.accountId))
      : null;
    const suppliedAccount = text(payload.account);
    if (savedAccount?.account && suppliedAccount && suppliedAccount !== savedAccount.account) {
      return { success: false, error: 'Credentials belong to a different Bambu account' };
    }
    const account = suppliedAccount || text(savedAccount?.account);
    if (!account) return { success: false, error: 'Bambu account is required' };
    const result = await cloud.requestVerifyCode({ account });
    return {
      success: result?.success === true,
      ...(text(result?.message) ? { message: text(result.message) } : {}),
      ...(text(result?.error) ? { error: text(result.error) } : {}),
    };
  }

  async function performCodeLogin(payload = {}) {
    if (typeof cloud.loginCode !== 'function') {
      return { success: false, error: 'Verification code login is unavailable' };
    }
    const account = text(payload.account);
    const loginResult = await cloud.loginCode({ account, code: payload.code });
    return completeLogin({
      account,
      remark: payload.remark,
      hasRemark: Object.hasOwn(payload, 'remark'),
      loginResult,
    });
  }

  function loginCode(payload = {}) {
    return enqueueMutation(() => performCodeLogin(payload));
  }

  async function performReauthentication(payload = {}) {
    const accountId = text(payload.accountId);
    const current = accountStore.getPrivateAccount(accountId);
    if (!current) return { success: false, error: 'Bambu account not found' };

    const suppliedAccount = text(payload.account);
    if (current.account && suppliedAccount && suppliedAccount !== current.account) {
      return { success: false, error: 'Credentials belong to a different Bambu account' };
    }
    const account = suppliedAccount || text(current.account);
    if (!account) return { success: false, error: 'Bambu account is required' };

    let loginResult;
    if (payload.method === 'code') {
      if (typeof cloud.loginCode !== 'function') {
        return { success: false, error: 'Verification code login is unavailable' };
      }
      loginResult = await cloud.loginCode({ account, code: payload.code });
    } else {
      if (typeof cloud.loginPassword !== 'function') {
        return { success: false, error: 'Password login is unavailable' };
      }
      loginResult = await cloud.loginPassword({ account, password: payload.password });
    }
    if (!loginResult?.success || !text(loginResult.accessToken)) {
      return publicLoginFailure(loginResult);
    }

    const publicAccount = accountStore.reauthenticateAccount(accountId, {
      account,
      accessToken: text(loginResult.accessToken),
      username: '',
    });
    const nextSnapshot = await performRefreshAccounts();
    return {
      success: true,
      account: nextSnapshot.accounts.find(({ accountId: id }) => id === publicAccount.accountId),
      snapshot: nextSnapshot,
    };
  }

  function reauthenticate(payload = {}) {
    return enqueueMutation(() => performReauthentication(payload));
  }

  function listAccounts() {
    return snapshot();
  }

  async function performRemarkUpdate(accountId, remark) {
    const account = accountStore.updateRemark(text(accountId), remark);
    if (!account) return { success: false, error: 'Bambu account not found' };
    rebuildRecords();
    return { success: true, account, snapshot: snapshot() };
  }


  function updateRemark(accountId, remark) {
    return enqueueMutation(() => performRemarkUpdate(accountId, remark));
  }

  async function performAccountRemoval(accountId) {
    const normalizedAccountId = text(accountId);
    const removed = accountStore.removeAccount(normalizedAccountId);
    if (!removed) return { success: false, error: 'Bambu account not found' };
    inventories.delete(normalizedAccountId);
    accountStates.delete(normalizedAccountId);
    rebuildRecords();
    return { success: true, removed, snapshot: snapshot() };
  }

  function removeAccount(accountId) {
    return enqueueMutation(() => performAccountRemoval(accountId));
  }

  function getRecord(serialNumber) {
    return records.get(normalizeSerial(serialNumber));
  }

  function getStudioCameraOwnerIds(serialNumber) {
    const record = getRecord(serialNumber);
    return record?.accountIds.filter((accountId) => accountStates.get(accountId)?.status !== 'invalid') ?? [];
  }

  function selectSource(record) {
    if (!record) return null;
    const localSource = record.sources.find(({ device }) => text(device?.accessCode));
    const ip = text(record.device.ip);
    if (ip && localSource) {
      return {
        mode: 'local',
        ip,
        accessCode: text(localSource.device.accessCode),
        source: localSource,
      };
    }

    return record.sources.find(({ account }) => (
      accountStates.get(account.accountId)?.status !== 'invalid'
      && text(account.accessToken)
      && text(account.username)
    )) || null;
  }

  function resolveMqttPayload({ serialNumber } = {}) {
    const record = getRecord(serialNumber);
    const selected = selectSource(record);
    if (!record || !selected) return null;
    if (selected.mode === 'local') {
      return {
        serialNumber: record.serialNumber,
        mode: 'local',
        ip: selected.ip,
        accessCode: selected.accessCode,
      };
    }
    return {
      serialNumber: record.serialNumber,
      mode: 'cloud',
      region: 'China',
      authToken: selected.account.accessToken,
      username: selected.account.username,
    };
  }

  function cameraAccessCode(record) {
    const source = record?.sources.find(({ device }) => text(device?.accessCode));
    return text(source?.device.accessCode);
  }

  function resolveCameraPayload({ serialNumber, legacyIp } = {}) {
    const record = records.get(addressSerial(serialNumber));
    if (!record) return null;
    const local = localPrinters.get(record.serialNumber);
    const legacyAddress = printerAddress(legacyIp);
    const fallback = !local?.ip && !local?.retiredIps.has(legacyAddress)
      && !claimedByDifferentDevice(record.serialNumber, legacyAddress, discoveryClaims) ? legacyAddress : '';
    const ip = record.device.ip || fallback;
    const accessCode = cameraAccessCode(record);
    if (!accessCode || !ip) return null;
    const payload = {
      serialNumber: record.serialNumber,
      dev_id: record.serialNumber,
      name: text(record.device.name) || record.serialNumber,
      ip,
      accessCode,
    };
    for (const field of ['model', 'modelCode', 'cameraMode']) {
      const value = text(record.device[field]);
      if (value) payload[field] = value;
    }
    return payload;
  }

  function getConnectionFingerprints() {
    const fingerprints = {};
    for (const serialNumber of [...records.keys()].sort()) {
      const payload = resolveMqttPayload({ serialNumber });
      if (!payload) continue;
      const privateMaterial = payload.mode === 'local'
        ? [payload.mode, payload.serialNumber, payload.ip, payload.accessCode]
        : [payload.mode, payload.serialNumber, payload.region, payload.authToken, payload.username];
      fingerprints[serialNumber] = createHash('sha256')
        .update(JSON.stringify(privateMaterial))
        .digest('hex');
    }
    return fingerprints;
  }

  synchronizeAccountStates();

  return {
    getConnectionFingerprints,
    getStudioCameraOwnerIds,
    listAccounts,
    loginCode,
    loginPassword,
    reauthenticate,
    refreshAccounts,
    updateDeviceAddress,
    hasManagedDevice: (serialNumber) => Boolean(getRecord(serialNumber)),
    removeAccount,
    requestVerifyCode,
    resolveCameraPayload,
    resolveMqttPayload,
    snapshot,
    updateRemark,
  };
}

module.exports = {
  DEFAULT_REFRESH_CONCURRENCY,
  createAccountRuntime,
};
