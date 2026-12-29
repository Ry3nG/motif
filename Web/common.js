const langQuery = new URLSearchParams(location.search).get('lang');
let pref;
try {
  pref = localStorage.getItem('motif.language');
} catch {}
let zh = (langQuery || pref || navigator.language).startsWith('zh');
document.documentElement.lang = zh ? 'zh-CN' : 'en';
function tr(en, cn) {
  return zh ? cn : en;
}

document.addEventListener('DOMContentLoaded', () => {
  const title = document.title;
  function localize() {
    document.documentElement.lang = tr('en', 'zh-CN');
    document.title = tr(title, document.documentElement.dataset.title || title);
    document.querySelectorAll('a[href]').forEach((a) => {
      const u = new URL(a.href, location.href);
      if (
        u.origin === location.origin &&
        !a.getAttribute('href').startsWith('#') &&
        u.pathname.endsWith('/')
      ) {
        u.searchParams.set('lang', tr('en', 'zh'));
        a.href = u.href;
      }
    });
  }
  localize();
  document.querySelectorAll('[data-language]').forEach((b) =>
    b.addEventListener('click', () => {
      const next = tr('zh', 'en'),
        url = new URL(location.href);
      url.searchParams.set('lang', next);
      try {
        localStorage.setItem('motif.language', next);
      } catch {}
      if (b.dataset.language !== 'inline') return location.assign(url);
      zh = next === 'zh';
      history.replaceState(history.state, '', url);
      localize();
      document.dispatchEvent(new Event('motiflanguagechange'));
    }),
  );
});
