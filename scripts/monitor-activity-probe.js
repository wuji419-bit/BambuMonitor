// Loaded before the production App only by the hidden activity QA host.
function installProbe() {
  const events = [];
  const cardSelector = '[data-printer-card], .compact-row, .mini-device';
  for (const type of ['animationstart', 'transitionrun']) {
    document.addEventListener(type, (event) => {
      const card = event.target.closest(cardSelector);
      if (!card) return;
      events.push({ type, name: event.animationName || event.propertyName, identity: identity(card), pseudo: event.pseudoElement });
    });
  }
  const identity = (card) => {
    const node = card.querySelector('.device-card__identity strong, .compact-row__identity strong, .mini-primary strong, header strong, strong');
    return node?.title || node?.textContent.trim() || card.getAttribute('aria-label') || '';
  };
  const originalAnimate = Element.prototype.animate;
  Element.prototype.animate = function (...args) {
    const animation = Reflect.apply(originalAnimate, this, args);
    const card = this.closest(cardSelector);
    if (card) {
      const frames = animation.effect.getKeyframes();
      const properties = [...new Set(frames.flatMap(Object.keys))].filter((key) => !['offset', 'computedOffset', 'easing', 'composite'].includes(key));
      events.push({ type: 'animate', name: this.className.toString(), identity: identity(card), properties, frames, duration: animation.effect.getTiming().duration });
    }
    return animation;
  };
  const controlName = (node) => node.getAttribute('aria-label') || node.textContent.trim() || node.title;
  window.qaFindButton = (pattern, root = document) => Array.from(root.querySelectorAll('button, summary, [role="button"], [role="menuitem"]'))
    .find((node) => new RegExp(pattern).test(controlName(node)));
  window.qaDevice = (selector, name) => Array.from(document.querySelectorAll(selector)).find((node) => identity(node) === name);
  window.qaRead = (selector, name) => {
    const card = window.qaDevice(selector, name);
    if (!card) return null;
    const rail = card.querySelector('[role="progressbar"]');
    const active = card.getAnimations({ subtree: true }).map((animation) => ({
      name: animation.animationName || animation.transitionProperty || animation.id,
      infinite: animation.effect?.getTiming().iterations === Infinity,
      duration: animation.effect?.getTiming().duration,
      state: animation.playState,
    }));
    return {
      text: card.innerText, accessible: card.getAttribute('aria-label'), status: card.dataset.status,
      connection: card.dataset.connection, progress: rail?.getAttribute('aria-valuenow') ?? null,
      progressLabel: rail?.getAttribute('aria-label') ?? null,
      progressCopy: rail?.getAttribute('aria-valuetext') ?? null,
      animations: active,
      railMask: rail && [rail, ...rail.children].map((node) => getComputedStyle(node).maskImage),
    };
  };
  const bounds = (node) => {
    if (!node) return null;
    const { left, top, right, bottom, width, height } = node.getBoundingClientRect();
    return { left, top, right, bottom, width, height };
  };
  window.qaActivityGeometry = (selector, name) => {
    const card = window.qaDevice(selector, name);
    const value = card.querySelector('.device-activity__value');
    const estimate = card.querySelector('.device-activity__estimate');
    const rail = card.querySelector('.activity-rail[role="progressbar"]');
    const fill = rail?.querySelector('.activity-rail__fill');
    const scale = card.querySelector('.activity-rail__scale');
    const illustration = card.querySelector('.device-printing-illustration');
    const svg = illustration?.querySelector('svg');
    return {
      shell: getComputedStyle(document.querySelector('.monitor-shell')).backgroundColor,
      card: getComputedStyle(card).backgroundColor,
      cardBounds: bounds(card),
      identity: bounds(card.querySelector('.device-name')),
      connection: bounds(card.querySelector('.device-transport')),
      value: value && { ...bounds(value), fontSize: parseFloat(getComputedStyle(value).fontSize), color: getComputedStyle(value).color },
      estimate: bounds(estimate),
      rail: rail && {
        ...bounds(rail), label: rail.getAttribute('aria-label'),
        min: rail.getAttribute('aria-valuemin'), max: rail.getAttribute('aria-valuemax'),
        now: rail.getAttribute('aria-valuenow'), fillClip: fill && getComputedStyle(fill).clipPath,
        masks: [rail, ...rail.querySelectorAll('*')].flatMap((node) => [undefined, '::before', '::after']
          .map((pseudo) => getComputedStyle(node, pseudo).maskImage)).filter((mask) => mask !== 'none'),
        scale: scale && Array.from(scale.children, (node) => ({ copy: node.textContent.trim(), ...bounds(node) })),
      },
      illustration: svg && {
        ...bounds(svg), hidden: illustration.getAttribute('aria-hidden'),
        geometry: Array.from(svg.querySelectorAll('path, polygon, polyline, use')).map((node) => {
          const reference = node.getAttribute('href');
          const shape = reference?.startsWith('#') ? document.getElementById(reference.slice(1)) : node;
          const { x, y, width, height } = node.getBBox();
          const style = getComputedStyle(node);
          const length = shape?.getTotalLength?.();
          let xReversals = 0;
          let direction = 0;
          for (let index = 1; length && index <= 180; index += 1) {
            const current = shape.getPointAtLength(length * index / 180).x;
            const previous = shape.getPointAtLength(length * (index - 1) / 180).x;
            if (Math.abs(current - previous) < width / 400) continue;
            const next = Math.sign(current - previous);
            if (direction && direction !== next) xReversals += 1;
            direction = next;
          }
          return { x, y, width, height, length, xReversals,
            closed: shape?.matches('polygon') || /z\s*$/i.test(shape?.getAttribute('d') || ''),
            definition: Boolean(node.closest('defs')), stroke: style.stroke, fill: style.fill,
            dash: style.strokeDasharray, opacity: Number(style.opacity) };
        }),
      },
    };
  };
  window.qaPanorama = (rootSelector, itemSelector) => {
    const root = document.querySelector(rootSelector);
    const rootBounds = bounds(root);
    return {
      root: rootBounds, viewport: [innerWidth, innerHeight],
      scale: devicePixelRatio,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      contentOverflow: root.scrollWidth - root.clientWidth,
      items: Array.from(root.querySelectorAll(itemSelector), (node) => ({
        name: identity(node), ...bounds(node),
        overflowX: node.scrollWidth - node.clientWidth, overflowY: node.scrollHeight - node.clientHeight,
      })),
    };
  };
  window.qaEvents = events;
  // Completion can use the production speech branch without producing host audio.
  Object.defineProperty(window, 'speechSynthesis', { value: { speak() {} } });
}

installProbe();
