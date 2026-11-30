async function connectMqttForRenderer(manager, payload = {}, logger) {
  try {
    const result = await manager.connect(payload);
    const response = { success: true, serialNumber: result.serialNumber };
    if (payload.mode === 'local' || payload.mode === 'cloud') response.mode = payload.mode;
    return response;
  } catch (error) {
    const message = error?.message || 'MQTT connection failed';
    if (logger && typeof logger.error === 'function') {
      logger.error({ operation: 'mqtt-connect-failed', message });
    }
    return { success: false, error: message };
  }
}

module.exports = {
  connectMqttForRenderer,
};
