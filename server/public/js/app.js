(function () {
  const $ = (s, r = document) => r.querySelector(s);

  // homepage rows: the < > buttons scroll a row sideways
  document.querySelectorAll('.row-wrap').forEach((wrap) => {
    const row = wrap.querySelector('.row');
    wrap.querySelectorAll('.row-btn').forEach((btn) => btn.addEventListener('click', () => {
      row.scrollBy({ left: (btn.dataset.dir === 'next' ? 1 : -1) * row.clientWidth * 0.85, behavior: 'smooth' });
    }));
  });
  const form = $('#search-form');
  const input = $('#q');
  const list = $('#suggestions');
  if (!form) return;

  // ---------- autocomplete ----------
  let timer, controller, active = -1;

  function closeList() { list.hidden = true; input.setAttribute('aria-expanded', 'false'); active = -1; }

  function render(items, text) {
    if (!items.length) {
      list.innerHTML = '<li class="none">No titles match &ldquo;' + escapeHtml(text) + '&rdquo;</li>';
    } else {
      list.innerHTML = items.map((m, i) =>
        '<li role="option" id="s' + i + '"><a href="/movie/' + m.id + '">' +
        (m.poster ? '<img src="' + m.poster + '" alt="" loading="lazy">' : '<span class="thumb"></span>') +
        '<span><strong>' + escapeHtml(m.title) + '</strong><small>' + m.year +
        (m.genres.length ? ' &middot; ' + escapeHtml(m.genres.join(', ')) : '') + '</small></span></a></li>'
      ).join('');
    }
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    active = -1;
  }

  input.addEventListener('input', () => {
    clearTimeout(timer);
    const text = input.value.trim();
    if (text.length < 2) return closeList();
    timer = setTimeout(async () => {
      if (controller) controller.abort();
      controller = new AbortController();
      try {
        const res = await fetch('/api/suggest?q=' + encodeURIComponent(text), { signal: controller.signal });
        render(await res.json(), text);
      } catch (e) { /* aborted or offline: keep typing */ }
    }, 180);
  });

  input.addEventListener('keydown', (e) => {
    const links = [...list.querySelectorAll('a')];
    if (e.key === 'Escape') return closeList();
    if (!links.length || list.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + links.length) % links.length;
      links.forEach((l, i) => l.classList.toggle('active', i === active));
      links[active].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && active >= 0) {
      e.preventDefault();
      location.href = links[active].href;
    }
  });
  document.addEventListener('click', (e) => { if (!form.contains(e.target)) closeList(); });

  // ---------- live filters (genres, sort, match, load more) ----------
  const grid = $('#grid');
  if (!grid) return;
  const chips = $('#genre-chips');
  const more = $('#more');
  const moreLink = $('#load-more');
  const empty = $('#empty');
  const count = $('#count');
  const sort = $('#sort');
  const match = $('#match');

  const state = {
    q: input.value.trim(),
    genres: new URLSearchParams(location.search).get('genres')?.split(',').filter(Boolean) || [],
    match: new URLSearchParams(location.search).get('match') === 'any' ? 'any' : 'all',
    sort: sort.value,
    like: new URLSearchParams(location.search).get('like') || '',
    page: 1,
  };

  function qs(page, genres = state.genres) {
    const p = new URLSearchParams();
    if (state.q) p.set('q', state.q);
    if (state.like) p.set('like', state.like);
    if (genres.length) p.set('genres', genres.join(','));
    if (genres.length > 1 && state.match === 'any') p.set('match', 'any');
    if (state.sort !== 'popular') p.set('sort', state.sort);
    if (page > 1) p.set('page', page);
    return p.toString();
  }

  const activeText = input.value.trim(); // the search the page is currently showing results for

  // If the search box text was changed or cleared, the shown results are out of date,
  // so load a fresh page instead of filtering the old ones.
  function searchChanged() {
    const text = input.value.trim();
    if (text === activeText) return false;
    state.q = text;
    state.like = '';
    location.href = '/search?' + qs(1);
    return true;
  }

  // the little x inside the search box: clear the search and show all movies again
  input.addEventListener('search', () => {
    if (input.value.trim() === '' && activeText !== '') {
      state.q = '';
      state.like = '';
      location.href = '/search?' + qs(1);
    }
  });

  async function load(page, append) {
    moreLink.classList.add('loading');
    try {
      const res = await fetch('/api/cards?' + qs(page));
      if (!res.ok) throw new Error('bad response');
      const data = await res.json();
      if (append) grid.insertAdjacentHTML('beforeend', data.html); else grid.innerHTML = data.html;
      state.page = data.page;
      more.hidden = !data.hasMore;
      empty.hidden = grid.children.length > 0;
      count.innerHTML = '<strong>' + data.total.toLocaleString('en-US') + '</strong> movie' + (data.total === 1 ? '' : 's') +
        (data.mode === 'similar' ? ' similar to ' + escapeHtml(data.anchorTitle) :
         data.mode === 'topic' ? ' about &ldquo;' + escapeHtml(state.q) + '&rdquo;' : '');
      moreLink.dataset.page = data.page;
      moreLink.href = '/search?' + qs(data.page + 1);
    } catch (e) {
      count.textContent = 'Could not load movies. Check your connection and try again.';
    } finally {
      moreLink.classList.remove('loading');
    }
  }

  function applyFilters() {
    if (searchChanged()) return;
    const query = qs(1);
    history.replaceState(null, '', query ? '/search?' + query : '/search');
    chips.querySelectorAll('.chip').forEach((c) => {
      const on = state.genres.includes(c.dataset.genre);
      c.classList.toggle('on', on);
      c.setAttribute('aria-pressed', on);
      const next = on ? state.genres.filter((g) => g !== c.dataset.genre) : state.genres.concat(c.dataset.genre);
      c.href = '/search?' + qs(1, next);
    });
    // keep the search form in sync so a search keeps the chosen genres
    ['genres', 'match', 'sort'].forEach((n) => form.querySelectorAll('input[name=' + n + ']').forEach((el) => el.remove()));
    const hidden = (n, v) => { const i = document.createElement('input'); i.type = 'hidden'; i.name = n; i.value = v; form.appendChild(i); };
    if (state.genres.length) hidden('genres', state.genres.join(','));
    if (state.genres.length > 1 && state.match === 'any') hidden('match', 'any');
    if (state.sort !== 'popular') hidden('sort', state.sort);
    match.hidden = state.genres.length < 2;
    load(1, false);
  }

  chips.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    e.preventDefault();
    const g = chip.dataset.genre;
    state.genres = state.genres.includes(g) ? state.genres.filter((x) => x !== g) : state.genres.concat(g);
    applyFilters();
  });
  sort.addEventListener('change', () => { state.sort = sort.value; applyFilters(); });
  match.addEventListener('change', (e) => { state.match = e.target.value; applyFilters(); });
  moreLink.addEventListener('click', (e) => { e.preventDefault(); load(state.page + 1, true); });

  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  window.escapeHtml = escapeHtml;
})();