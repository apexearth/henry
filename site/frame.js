// The hero: a screenshot first, so the page is quick, then the live demo in its place once the
// page has loaded. The demo is drawn at desktop size and scaled to fit, so it reads as the app.
// Phones, narrow windows and data savers keep the picture and its "Try it live" button.
(() => {
  const frame = document.getElementById("frame");
  if (!frame) return;
  const W = 1360, H = 850;
  const wide = matchMedia("(min-width: 900px)");
  if (!wide.matches || navigator.connection?.saveData) return;
  frame.classList.add("will-live");

  // Up to a little larger than life on big screens, so the app's text isn't tiny there.
  function fit(iframe) {
    const s = Math.min(1.2, frame.clientWidth / W);
    iframe.style.transform = `scale(${s})`;
    frame.style.height = `${H * s}px`;
  }

  function live() {
    const iframe = document.createElement("iframe");
    iframe.src = "demo/";
    iframe.title = "Henry, live demo";
    iframe.width = String(W);
    iframe.height = String(H);
    iframe.addEventListener("load", () => setTimeout(() => frame.classList.add("live"), 1200), { once: true });
    frame.append(iframe);
    fit(iframe);
    new ResizeObserver(() => fit(iframe)).observe(frame);
  }

  const start = () => ("requestIdleCallback" in window ? requestIdleCallback(live, { timeout: 2000 }) : setTimeout(live, 300));
  if (document.readyState === "complete") start();
  else addEventListener("load", start, { once: true });
})();
