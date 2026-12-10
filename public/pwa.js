(() => {
  "use strict";
  if (window.__MANBANPAI_PWA__) return;
  window.__MANBANPAI_PWA__ = true;

  const style = document.createElement("style");
  style.textContent = [
    "#mbp-pwa-ui{position:fixed;z-index:10000;right:max(12px,env(safe-area-inset-right));bottom:max(12px,env(safe-area-inset-bottom));display:flex;align-items:center;gap:8px;font:500 12px/1.4 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#eee8da}",
    "#mbp-pwa-ui button{appearance:none;border:1px solid rgba(218,190,125,.38);border-radius:999px;background:rgba(16,23,33,.94);color:#ead9ad;padding:9px 13px;box-shadow:0 5px 20px rgba(0,0,0,.24);backdrop-filter:blur(12px);cursor:pointer}",
    "#mbp-pwa-ui button:focus-visible{outline:2px solid #dabe7d;outline-offset:3px}",
    "#mbp-pwa-offline{display:none;border:1px solid rgba(220,150,120,.4);border-radius:999px;background:rgba(54,31,30,.96);color:#f0b6a2;padding:7px 10px}",
    "#mbp-pwa-update{display:none}",
    "@media(max-width:600px){#mbp-pwa-ui{right:max(8px,env(safe-area-inset-right));bottom:max(8px,env(safe-area-inset-bottom));gap:6px}#mbp-pwa-ui button{padding:8px 11px;font-size:11px}}"
  ].join("");
  document.head.appendChild(style);

  const ui = document.createElement("div");
  ui.id = "mbp-pwa-ui";
  const offline = document.createElement("span");
  offline.id = "mbp-pwa-offline";
  offline.setAttribute("role", "status");
  offline.setAttribute("aria-live", "polite");
  offline.textContent = "離線中 · 曲譜與雲端資料需網路";

  const install = document.createElement("button");
  install.type = "button";
  install.textContent = "安裝說明";
  install.setAttribute("aria-label", "安裝慢半拍譜間");

  const update = document.createElement("button");
  update.type = "button";
  update.id = "mbp-pwa-update";
  update.textContent = "更新版本";
  ui.append(offline, install, update);
  document.body.appendChild(ui);

  const standalone = () =>
    window.matchMedia("(display-mode: standalone)").matches ||
    window.matchMedia("(display-mode: minimal-ui)").matches ||
    window.navigator.standalone === true;

  const refreshNetwork = () => {
    offline.style.display = navigator.onLine ? "none" : "inline-flex";
  };
  window.addEventListener("online", refreshNetwork);
  window.addEventListener("offline", refreshNetwork);
  refreshNetwork();

  if (standalone()) {
    install.style.display = "none";
    ui.style.display = "none";
  }

  let installPrompt = null;
  window.addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    installPrompt = event;
    install.textContent = "安裝慢半拍";
  });
  window.addEventListener("appinstalled", () => {
    installPrompt = null;
    install.style.display = "none";
  });

  install.addEventListener("click", async () => {
    if (installPrompt) {
      const promptEvent = installPrompt;
      installPrompt = null;
      try {
        await promptEvent.prompt();
        await promptEvent.userChoice;
      } catch (error) {
        console.info("[PWA] Install prompt was not completed.", error);
      }
      if (!standalone()) install.textContent = "安裝說明";
      return;
    }
    window.alert([
      "安裝慢半拍譜間",
      "",
      "iPhone / iPad：使用 Safari 開啟本頁，點「分享」，再選「加入主畫面」。",
      "Android：使用 Chrome 開啟本頁，從瀏覽器選單選擇「安裝應用程式」或「加入主畫面」。",
      "Mac：Chrome / Edge 可使用網址列的安裝圖示；Safari 可從「檔案」選單選擇「加入 Dock」。",
      "",
      "離線時只提供已快取的網站介面。私人曲譜、PDF、MP3、MIDI 與雲端資料仍需要網路。"
    ].join("\n"));
  });

  let registration = null;
  let reloadAfterUpdate = false;
  update.addEventListener("click", () => {
    if (!registration || !registration.waiting) return;
    reloadAfterUpdate = true;
    update.disabled = true;
    update.textContent = "正在更新…";
    registration.waiting.postMessage({ type: "SKIP_WAITING" });
  });

  if ("serviceWorker" in navigator && window.location.protocol === "https:") {
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (reloadAfterUpdate) window.location.reload();
    });
    window.addEventListener("load", async () => {
      try {
        registration = await navigator.serviceWorker.register("/sw.js", {
          scope: "/",
          updateViaCache: "none"
        });
        if (registration.waiting && navigator.serviceWorker.controller) {
          update.style.display = "inline-flex";
        }
        registration.addEventListener("updatefound", () => {
          const worker = registration.installing;
          if (!worker) return;
          worker.addEventListener("statechange", () => {
            if (worker.state === "installed" && navigator.serviceWorker.controller) {
              update.style.display = "inline-flex";
            }
          });
        });
        try { await registration.update(); } catch (_) {}
      } catch (error) {
        console.warn("[PWA] Service worker registration failed:", error);
      }
    });
  }
})();