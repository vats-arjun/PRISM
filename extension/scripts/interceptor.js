// Permission Guard - MAIN World Interceptor (Phase 2)
// Wraps browser permission APIs to detect and report calls in real time.
// Note: chrome.* extension APIs are NOT available in the MAIN world.

(function () {
  "use strict";

  console.log("[PermissionGuard:MAIN] Loaded");

  // ── Helpers ──────────────────────────────────────────────────────────

  /**
   * Parse the first http(s) URL from an Error stack trace.
   * Falls back to the current page URL for inline scripts.
   */
  function parseInitiatorUrl(stack) {
    if (!stack) return window.location.href;
    // Match URLs like https://example.com/foo.js:10:5 or (https://…)
    const urlRe = /(?:https?:\/\/[^\s):]+)/g;
    const matches = stack.match(urlRe);
    if (matches && matches.length > 0) {
      // Skip the first match if it points to the extension's own interceptor
      for (let i = 0; i < matches.length; i++) {
        const url = matches[i];
        if (!url.includes("interceptor.js")) return url;
      }
      return matches[0];
    }
    return window.location.href;
  }

  /**
   * Capture common behavioral signals at the moment of a call.
   */
  function captureContext(apiName, details) {
    const stack = new Error().stack || "";
    return {
      api: apiName,
      details: details || {},
      hasUserGesture: Boolean(navigator.userActivation?.isActive),
      stack: stack,
      initiatorUrl: parseInitiatorUrl(stack),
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
    } catch (e) {
      console.warn("[PermissionGuard:MAIN] postMessage failed:", e);
    }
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
