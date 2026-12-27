const BRIDGE_READY_EVENT = 'beauessence:reauth-bridge-ready';
const BRIDGE_FAILED_EVENT = 'beauessence:reauth-bridge-failed';
const BRIDGE_TIMEOUT_MS = 30_000;

let preparation;

function waitForBridge(target) {
  if (target.__beauessenceReauthBridgeReady === true) return Promise.resolve();
  if (target.__beauessenceReauthBridgeFailed === true)
    return Promise.reject(new Error(BRIDGE_FAILED_EVENT));

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      globalThis.clearTimeout(timer);
      target.removeEventListener(BRIDGE_READY_EVENT, onReady);
      target.removeEventListener(BRIDGE_FAILED_EVENT, onFailure);
    };
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onFailure = () => {
      cleanup();
      reject(new Error(BRIDGE_FAILED_EVENT));
    };
    const timer = globalThis.setTimeout(() => {
      cleanup();
      reject(new Error('bridge timeout'));
    }, BRIDGE_TIMEOUT_MS);
    // cleanup 會把兩個都拿掉，只會跑一次。
    target.addEventListener(BRIDGE_READY_EVENT, onReady);
    target.addEventListener(BRIDGE_FAILED_EVENT, onFailure);
  });
}

function loadStylesheet(documentRef) {
  // In server mode the CAL-PILOT loader has already added this stylesheet.
  if (
    documentRef.querySelector(
      'link[data-business-reauth-style], link[data-calendar-pilot-style]'
    )
  )
    return Promise.resolve();

  const stylesheet = documentRef.createElement('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = '../calendar-pilot.css';
  stylesheet.dataset.businessReauthStyle = '';
  return new Promise((resolve, reject) => {
    stylesheet.addEventListener('load', resolve, { once: true });
    stylesheet.addEventListener(
      'error',
      () => {
        stylesheet.remove();
        reject(new Error('stylesheet failed'));
      },
      { once: true }
    );
    documentRef.head.append(stylesheet);
  });
}

/** Loads Google + TOTP only once it is needed: the Business tab, or a deletion.
 * The reasons inside are only the `cause`; people read the one text below. */
export function prepareBusinessReauthentication({
  target = globalThis.window,
  documentRef = globalThis.document
} = {}) {
  if (preparation) return preparation;
  preparation = (async () => {
    await loadStylesheet(documentRef);
    const ready = waitForBridge(target);
    await import('../calendar-pilot-client.js');
    await ready;
  })().catch((error) => {
    preparation = undefined;
    throw new Error('現在開不了重新登入的畫面', { cause: error });
  });
  return preparation;
}
