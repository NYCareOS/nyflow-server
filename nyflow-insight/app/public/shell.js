(() => {
  const body = document.body;
  const menuBtn = document.getElementById("menuBtn");
  const backdrop = document.getElementById("navBackdrop");
  const tvBtn = document.getElementById("tvBtn");

  function setNav(open) {
    body.classList.toggle("nav-open", Boolean(open));
    if (menuBtn) menuBtn.setAttribute("aria-expanded", String(Boolean(open)));
  }

  function setTV(on) {
    body.classList.toggle("tv", Boolean(on));
    if (tvBtn) tvBtn.setAttribute("aria-pressed", String(Boolean(on)));
  }

  if (menuBtn) menuBtn.addEventListener("click", () => setNav(!body.classList.contains("nav-open")));
  if (backdrop) backdrop.addEventListener("click", () => setNav(false));
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && body.classList.contains("nav-open")) {
      setNav(false);
      if (menuBtn) menuBtn.focus();
    }
  });

  if (tvBtn) {
    tvBtn.addEventListener("click", () => setTV(!body.classList.contains("tv")));
    if (new URLSearchParams(location.search).get("tv") === "1") setTV(true);
  }

  document.querySelectorAll(".sidebar a.sb-btn").forEach(a => {
    a.addEventListener("click", () => setNav(false));
  });

  window.nyflowShell = { setNav, setTV };
})();
