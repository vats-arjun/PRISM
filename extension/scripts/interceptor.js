// Permission Guard - MAIN World Interceptor (Phase 6 Hardened)
// Wraps browser permission APIs to detect and report calls in real time.
// Note: chrome.* extension APIs are NOT available in the MAIN world.

(function () {
  "use strict";

  console.log("[PermissionGuard:MAIN] Loaded");

  // ── Helpers ──────────────────────────────────────────────────────────

  /**
   * Parse the first valid http(s) script URL from an Error stack trace.
   * Skips chrome-extension:// frames and ignores blob:/data:/about: URLs,
   * falling back to window.location.href if no valid http(s) origin is found.
   */
  function parseInitiatorUrl(stack) {
    if (!stack || typeof stack !== "string") return window.location.href;

    const tokenRe = /(?:chrome-extension|blob|data|about|https?):[^\s)]+/gi;
    const matches = stack.match(tokenRe);
    if (matches && matches.length > 0) {
      for (let i = 0; i < matches.length; i++) {
        const raw = matches[i];
        const lower = raw.toLowerCase();

        if (
          lower.startsWith("chrome-extension://") ||
          lower.startsWith("blob:") ||
          lower.startsWith("data:") ||
          lower.startsWith("about:")
        ) {
          continue;
        }

        if (lower.startsWith("http://") || lower.startsWith("https://")) {
          // Strip trailing :line:col from stack frame URL
          const cleaned = raw.replace(/:\d+(?::\d+)?$/, "");
          if (!cleaned.includes("interceptor.js")) {
            return cleaned;
          }
        }
      }
    }

    return window.location.href;
  }

  /**
   * Capture common behavioral signals at the moment of a call.
   */
  function captureContext(apiName, details) {
    const rawStack = new Error().stack || "";
    const stack = rawStack.slice(0, 1500);
    return {
      api: apiName,
      details: details || {},
      hasUserGesture: Boolean(navigator.userActivation?.isActive),
      stack: stack,
      initiatorUrl: parseInitiatorUrl(rawStack),
      pageUrl: window.location.href,
      isInIframe: (function () { try { return window.self !== window.top; } catch (_) { return true; } })(),
      timestamp: Date.now()
    };
  }

  /**
   * Dispatch a structured-clone-safe event to the bridge (ISOLATED world).
   */
  function emit(payload) {
    try {
      window.postMessage({ source: "PERM_GUARD_EVENT", payload: payload }, "*");
    } catch (_) {}
  }

  // ── 1. Geolocation ──────────────────────────────────────────────────

  if (navigator.geolocation) {
    const origGetCurrentPosition =
      navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);
    const origWatchPosition =
      navigator.geolocation.watchPosition.bind(navigator.geolocation);

    navigator.geolocation.getCurrentPosition = function (success, error, options) {
      emit(captureContext("geolocation.getCurrentPosition", {
        enableHighAccuracy: Boolean(options?.enableHighAccuracy)
      }));
      return origGetCurrentPosition(success, error, options);
    };

    navigator.geolocation.watchPosition = function (success, error, options) {
      emit(captureContext("geolocation.watchPosition", {
        enableHighAccuracy: Boolean(options?.enableHighAccuracy)
      }));
      return origWatchPosition(success, error, options);
    };
  }

  // ── 2. Media Devices (getUserMedia) ─────────────────────────────────

  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    const origGetUserMedia =
      navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);

    navigator.mediaDevices.getUserMedia = function (constraints) {
      emit(captureContext("mediaDevices.getUserMedia", {
        video: Boolean(constraints?.video),
        audio: Boolean(constraints?.audio)
      }));
      return origGetUserMedia(constraints);
    };
  }

  // ── 3. Notification.requestPermission ───────────────────────────────

  if (typeof Notification !== "undefined" && Notification.requestPermission) {
    const origRequestPermission = Notification.requestPermission.bind(Notification);

    Notification.requestPermission = function (callback) {
      emit(captureContext("Notification.requestPermission", {
        currentPermission: Notification.permission
      }));
      return origRequestPermission(callback);
    };
  }

  // ── 4. Clipboard API ───────────────────────────────────────────────

  if (navigator.clipboard) {
    if (navigator.clipboard.readText) {
      const origReadText = navigator.clipboard.readText.bind(navigator.clipboard);

      navigator.clipboard.readText = function () {
        emit(captureContext("clipboard.readText"));
        return origReadText();
      };
    }

    if (navigator.clipboard.read) {
      const origRead = navigator.clipboard.read.bind(navigator.clipboard);

      navigator.clipboard.read = function () {
        emit(captureContext("clipboard.read"));
        return origRead();
      };
    }
  }

  // ── 5. Permissions API (query) ──────────────────────────────────────

  if (navigator.permissions && navigator.permissions.query) {
    const origQuery = navigator.permissions.query.bind(navigator.permissions);

    navigator.permissions.query = function (descriptor) {
      emit(captureContext("permissions.query", {
        name: descriptor?.name || "unknown"
      }));
      return origQuery(descriptor);
    };
  }

  // ── Phase 1 keepalive ping ──────────────────────────────────────────

  window.postMessage(
    { source: "PERM_GUARD_PING", url: window.location.href },
    "*"
  );
})();
