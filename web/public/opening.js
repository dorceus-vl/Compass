// Opening screen: the installed app (home screen, or the iPhone, iPad and Android apps) shows its picture once per launch,
// never in a browser tab. Loaded in <head> so it is there before first paint. Drawn by html.opening::before in web/src/app.css.
// The 3 s cap keeps a slow or missing picture from holding up the app.
(() => {
  const root = document.documentElement;
  let opened = true;
  try {
    opened = !!sessionStorage.getItem("opened");
    sessionStorage.setItem("opened", "1");
  } catch {}
  const installed =
    navigator.standalone || matchMedia("(display-mode: standalone)").matches || window.Capacitor?.isNativePlatform?.();
  if (opened || !installed) return;
  root.classList.add("opening");
  const close = () => {
    root.classList.add("opening-out");
    setTimeout(() => root.classList.remove("opening", "opening-out"), 400);
  };
  const cap = setTimeout(close, 3000);
  const picture = new Image();
  picture.onload = () => {
    clearTimeout(cap);
    setTimeout(close, 1200);
  };
  picture.src = "/icons/opening.jpg";
})();
