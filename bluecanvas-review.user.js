// ==UserScript==
// @name         Blue Canvas : relecteurs (review:)
// @namespace    https://github.com/levy-dmvp/bluecanvas-userscripts
// @version      0.4.1
// @author       Levy Naly
// @description  Cases « Relecteurs » qui lisent et écrivent la ligne « review: Prénom, Prénom » de la description d'un déploiement Blue Canvas.
// @match        https://*.bluecanvas.io/*
// @updateURL    https://raw.githubusercontent.com/levy-dmvp/bluecanvas-userscripts/main/bluecanvas-review.user.js
// @downloadURL  https://raw.githubusercontent.com/levy-dmvp/bluecanvas-userscripts/main/bluecanvas-review.user.js
// @noframes
// @grant        none
// ==/UserScript==
//
// La ligne review: est faite pour être lue par un webhook Blue Canvas (deployments/created à la
// soumission, deployments/commented), qui prévient les relecteurs (Discord…).
//   - Prénoms proposés : bouton ⚙ du bloc « Relecteurs », une liste par navigateur (localStorage du site).
//   - Formulaire de création ou brouillon (/deployments/create/…, /deployments/draft/…, /deployments/<n>
//     d'un brouillon) : les cases écrivent dans l'éditeur de description ; l'enregistrement reste celui
//     de Blue Canvas, aucun commentaire.
//   - Page d'un déploiement soumis (/deployments/<n>) : bloc dans l'en-tête ; « Enregistrer » met à jour la description (mutation
//     native UpdateDeploymentDescription) et poste un commentaire « review: … » pour les seuls relecteurs
//     jamais pingés sur ce déploiement (absents de l'ancienne ligne et des commentaires review:). Retirer
//     quelqu'un ne poste rien.
//   - Liste des déploiements (/deployments, /deployments/<statut>) : filtres « Auteur » (préfixe du titre
//     « [Levy] … ») et « Relecteur » (ligne review: de la description) à droite de Source et Target. Ils
//     masquent les lignes chargées ; « View More » en charge d'autres, filtrées aussitôt.

(function () {
  'use strict';

  const KEY = 'bcReview.reviewers';

  /** Prénoms proposés, saisis par ⚙ ; vide tant que rien n'est saisi. */
  function reviewers() {
    try {
      const list = JSON.parse(localStorage.getItem(KEY));
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [];
    }
  }

  function configure() {
    const input = prompt('Prénoms des relecteurs, séparés par des virgules :', reviewers().join(', '));
    if (input === null) return;
    const list = input.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
    try {
      localStorage.setItem(KEY, JSON.stringify(list));
    } catch (e) {
      alert('Impossible d\'enregistrer la liste : ' + e.message);
    }
    panel?.remove(); // reconstruit au tick suivant
  }

  // Les sauts de ligne de l'éditeur arrivent en « <br> » en fin de ligne : ni prénom, ni à perdre.
  const LINE = /^[ \t]*review[ \t]*:(.*?)(<br>)?[ \t]*$/im;
  const fold = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

  /** Prénoms de la ligne review: d'un texte, dans leur graphie de la liste quand ils y sont. */
  function parse(text) {
    const m = (text || '').match(LINE);
    if (!m) return [];
    return m[1]
      .split(/[,;]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((n) => reviewers().find((r) => fold(r) === fold(n)) || n);
  }

  const line = (names) => 'review: ' + names.join(', ');

  /** Description Markdown avec la ligne review: remplacée, ajoutée ou retirée ; le reste intact. */
  function withLine(text, names) {
    text = text || '';
    if (LINE.test(text)) {
      return names.length
        ? text.replace(LINE, (all, list, br) => line(names) + (br || ''))
        : text.replace(/\n*^[ \t]*review[ \t]*:.*$\n?/im, '\n').replace(/^\n+/, '').replace(/(<br>)?\s*$/, '');
    }
    if (!names.length) return text;
    return text.trim() ? text.replace(/\s+$/, '') + '\n\n' + line(names) : line(names);
  }

  async function gql(query, variables) {
    const res = await fetch('/apis/graphql', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    const json = await res.json();
    if (json.errors && json.errors.length) throw new Error(json.errors.map((e) => e.message).join(' | '));
    return json.data;
  }

  async function load(number) {
    const d = await gql(
      'query($n:Int!){deployment(number:$n){id isDraft description} deploymentDiscussion(number:$n){body}}',
      { n: number }
    );
    return { ...d.deployment, description: d.deployment.description || '', comments: d.deploymentDiscussion };
  }

  /** Enregistre la sélection sur un déploiement existant ; renvoie les prénoms pingés par commentaire. */
  async function persist(number, names) {
    const cur = await load(number);
    const pinged = new Set(
      [cur.description, ...cur.comments.map((c) => c.body)].flatMap(parse).map(fold)
    );
    await gql(
      'mutation($id:ID!,$description:String!){updateDeployment(input:{id:$id,description:$description}){deployment{id}}}',
      { id: cur.id, description: withLine(cur.description, names) }
    );
    const added = names.filter((n) => !pinged.has(fold(n)));
    if (added.length) {
      await gql(
        'mutation($deployment:Int!,$body:String!){createDeploymentComment(deployment:$deployment,body:$body){comment{id}}}',
        { deployment: number, body: line(added) }
      );
    }
    return added;
  }

  // --- Éditeur de description (formulaire de création) -------------------------------------------

  const editor = () => document.querySelector('.tiptap.ProseMirror')?.editor;

  function editorText(ed) {
    const lines = [];
    ed.state.doc.forEach((node) => lines.push(node.textContent));
    return lines.join('\n');
  }

  /** Remplace, ajoute ou retire le paragraphe review: de l'éditeur, sans toucher au reste. */
  function writeEditor(ed, names) {
    const doc = ed.state.doc;
    let at = null;
    doc.forEach((node, offset) => {
      if (at === null && node.type.name === 'paragraph' && LINE.test(node.textContent)) {
        at = { from: offset, to: offset + node.nodeSize };
      }
    });
    const para = { type: 'paragraph', content: [{ type: 'text', text: line(names) }] };
    if (at) {
      if (names.length) ed.chain().insertContentAt(at, para).run();
      else ed.chain().deleteRange(at).run();
    } else if (names.length) {
      const empty = doc.childCount === 1 && !doc.firstChild.textContent;
      ed.chain().insertContentAt(empty ? { from: 0, to: doc.content.size } : doc.content.size, para).run();
    }
    // Le composant de Blue Canvas ne recopie l'éditeur dans le formulaire qu'au blur.
    ed.emit('blur', { editor: ed, event: new FocusEvent('blur'), transaction: ed.state.tr });
  }

  // --- Affichage ---------------------------------------------------------------------------------

  let panel = null; // bloc inséré dans la page ; retiré = reconstruit au tick suivant

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  }

  /** Bouton qui ne soumet jamais le formulaire où il se trouve. */
  function button(text, cls, title) {
    const b = el('button', cls, text);
    b.type = 'button';
    if (title) b.title = title;
    return b;
  }

  /** Cases des prénoms de la liste et de ceux déjà dans la ligne, plus ⚙ pour éditer la liste. */
  function checkboxes(selected, onChange) {
    const wrap = el('div');
    const list = reviewers();
    const names = [...list, ...selected.filter((n) => !list.includes(n))];
    if (!names.length) wrap.append(el('span', 'slds-text-color_weak', 'Aucun prénom : ⚙ pour en saisir. '));
    const boxes = names.map((n) => {
      const label = el('label');
      label.style.cssText = 'display:inline-flex;align-items:center;margin-right:.75rem;white-space:nowrap;cursor:pointer';
      const cb = el('input');
      cb.type = 'checkbox';
      cb.value = n;
      cb.checked = selected.includes(n);
      cb.style.marginRight = '.25rem';
      label.append(cb, n);
      wrap.append(label);
      return cb;
    });
    const picked = () => boxes.filter((b) => b.checked).map((b) => b.value);
    boxes.forEach((b) => b.addEventListener('change', () => onChange(picked())));
    const gear = button('⚙', 'slds-button slds-button_icon', 'Modifier la liste des prénoms');
    gear.addEventListener('click', configure);
    wrap.append(gear);
    return wrap;
  }

  /** Bloc « Relecteurs » de l'en-tête d'un déploiement soumis, avec menu déroulant. */
  function headerBlock(number, description) {
    const current = parse(description);
    const li = el('li', 'slds-page-header__detail-block');
    li.style.position = 'relative';
    li.append(el('div', 'slds-text-title slds-truncate', 'Relecteurs'));
    const value = el('span', 'inline-flex items-center');
    const summary = el('span', current.length ? '' : 'slds-text-color_weak', current.join(', ') || '—');
    const edit = button(
      '✎',
      'slds-button slds-button_icon slds-button_icon-border slds-button_icon-x-small slds-m-left_xx-small',
      'Choisir les relecteurs'
    );
    value.append(summary, edit);
    li.append(value);

    // Blue Canvas passe ses .slds-dropdown en position fixed (menus flottants) : on l'ancre au bloc.
    const menu = el('div', 'slds-dropdown');
    menu.style.cssText =
      'display:none;position:absolute;top:100%;right:0;left:auto;transform:none;margin-top:.25rem;' +
      'padding:.5rem .75rem;min-width:18rem;max-width:22rem;white-space:normal';
    const status = el('div', 'slds-text-color_weak slds-m-top_x-small');
    const save = button('Enregistrer', 'slds-button slds-button_brand slds-m-top_x-small');
    save.disabled = true;
    let picked = current;
    menu.append(
      checkboxes(current, (names) => {
        picked = names;
        save.disabled = false;
        status.textContent = '';
      }),
      save,
      status
    );
    li.append(menu);

    edit.addEventListener('click', () => (menu.style.display = menu.style.display === 'none' ? 'block' : 'none'));
    document.addEventListener('click', (e) => {
      if (!li.contains(e.target)) menu.style.display = 'none';
    });
    save.addEventListener('click', async () => {
      save.disabled = true;
      status.textContent = 'Enregistrement…';
      try {
        const added = await persist(number, picked);
        status.textContent = added.length ? 'Enregistré, ping : ' + added.join(', ') : 'Enregistré, aucun ping';
        setTimeout(() => location.reload(), 1200);
      } catch (e) {
        status.textContent = 'Erreur : ' + e.message;
        save.disabled = false;
      }
    });
    return li;
  }

  /** Champ « Relecteurs » sous la description d'un formulaire (création, brouillon). */
  function formBlock(ed) {
    const box = el('div', 'slds-form-element slds-m-top_x-small');
    box.append(el('span', 'slds-form-element__label', 'Relecteurs'));
    box.append(checkboxes(parse(editorText(ed)), (names) => writeEditor(ed, names)));
    return box;
  }

  /** Attend un élément de la page (rendu asynchrone de Blue Canvas) ; null si la page a changé. */
  function waitFor(find) {
    const path = location.pathname;
    return new Promise((done) => {
      const t = setInterval(() => {
        const found = find();
        if (found || location.pathname !== path) clearInterval(t), done(location.pathname === path ? found : null);
      }, 300);
    });
  }

  async function showPage(number) {
    const cur = await load(number);
    // Un brouillon s'ouvre en formulaire : écrire par l'API serait écrasé par son enregistrement.
    if (cur.isDraft) return formPage();
    const row = await waitFor(() => document.querySelector('.slds-page-header__detail-row'));
    if (!row) return;
    panel = headerBlock(number, cur.description);
    row.append(panel);
  }

  async function formPage() {
    const ed = await waitFor(editor);
    const field = ed?.options.element.closest('.slds-form-element');
    if (!field) return;
    panel = formBlock(ed);
    field.after(panel);
  }

  // --- Filtres Auteur / Relecteur de la liste des déploiements -----------------------------------

  const filter = { author: '', reviewer: '' }; // prénoms choisis, gardés le temps de l'onglet
  const descriptions = new Map(); // numéro → description, lue une fois par numéro
  let fetching = false;
  const LOAD_LIMIT = 200; // lignes chargées au plus par « View More » automatique (All Requests : 2 400+)
  let loadedAt = -1; // nombre de lignes au dernier clic sur « View More », pour ne pas recliquer pendant le chargement
  let clickedAt = 0; // heure de ce clic : sans nouvelle ligne au bout de 5 s, on reclique

  /** Bouton « View More » de la liste, absent quand tout est chargé. */
  const viewMore = () =>
    [...document.querySelectorAll('section.slds-card footer button')].find((b) => b.textContent.trim() === 'View More');

  /** Filtre actif : charge la suite tant que la limite n'est pas atteinte ; renvoie l'état du chargement. */
  function loadMore(rows) {
    const more = viewMore();
    if (!more) return 'all';
    if (rows >= LOAD_LIMIT) return 'limit';
    if (rows < loadedAt) loadedAt = -1; // autre vue ou liste rechargée
    if (rows > loadedAt || Date.now() - clickedAt > 5000) {
      loadedAt = rows;
      clickedAt = Date.now();
      more.click();
    }
    return 'loading';
  }

  /** Auteur d'une demande : préfixe du titre « [Levy] … », seule trace sur un compte partagé. */
  const author = (title) => (title.match(/^\s*\[\s*([^\]]+?)\s*\]/) || [])[1] || '';

  /** Descriptions des lignes pas encore lues, en une requête (alias par numéro). */
  async function fetchDescriptions(missing) {
    fetching = true;
    try {
      const d = await gql('{' + missing.map((n) => `d${n}:deployment(number:${n}){description}`).join(' ') + '}');
      missing.forEach((n) => descriptions.set(n, d['d' + n]?.description || ''));
    } finally {
      fetching = false;
    }
    applyFilter();
  }

  /** Icône du sprite SLDS de Blue Canvas (nom de fichier haché : repris d'une icône de la page). */
  function icon(sprite, name, cls) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', cls);
    const use = document.createElementNS(NS, 'use');
    use.setAttribute('href', sprite + '#' + name);
    svg.append(use);
    return svg;
  }

  let openMenu = null; // menu déroulant ouvert, attaché à body comme ceux de Blue Canvas

  function closeMenu() {
    openMenu?.remove();
    openMenu = null;
  }

  /**
   * Combobox au balisage des filtres Source / Target (bc-combobox) : menu en position fixe sous le
   * champ, saisie qui filtre les prénoms, croix pour effacer.
   */
  function combobox(label, key, sprite) {
    const root = el('div', 'slds-form-element bc-combobox w-48 slds-m-left_xx-small bcr-filter');
    root.append(el('label', 'slds-assistive-text slds-form-element__label', label));
    const control = el('div', 'slds-form-element__control');
    const container = el('div', 'slds-combobox_container');
    const combo = el('div', 'slds-combobox slds-dropdown-trigger slds-dropdown-trigger_click');
    combo.setAttribute('role', 'combobox');
    combo.setAttribute('aria-haspopup', 'listbox');
    combo.setAttribute('aria-expanded', 'false');
    const field = el('div', 'slds-combobox__form-element slds-input-has-icon');
    field.setAttribute('role', 'none');
    const input = el('input', 'slds-input slds-combobox__input slds-combobox__input-value');
    Object.assign(input, { type: 'text', placeholder: label, autocomplete: 'off' });
    input.setAttribute('role', 'textbox');
    field.append(input);
    combo.append(field);
    container.append(combo);
    control.append(container);
    root.append(control);

    /** Icône de droite : flèche sans valeur, croix d'effacement avec valeur (comme Source / Target). */
    function render() {
      input.value = filter[key];
      input.title = filter[key] ? label + ' : ' + filter[key] : '';
      field.querySelector('.bcr-icon')?.remove();
      if (filter[key]) {
        field.className = 'slds-combobox__form-element slds-input-has-icon slds-input-has-icon_group-right';
        const group = el('div', 'slds-input__icon-group slds-input__icon-group_right bcr-icon');
        const clear = button('', 'slds-button slds-button_icon slds-input__icon slds-input__icon_right', 'Remove selected option');
        clear.append(icon(sprite, 'close', 'slds-button__icon'), el('span', 'slds-assistive-text', 'Remove selected option'));
        clear.addEventListener('mousedown', (e) => e.preventDefault());
        clear.addEventListener('click', () => choose(''));
        group.append(clear);
        field.append(group);
      } else {
        field.className = 'slds-combobox__form-element slds-input-has-icon slds-input-has-icon_right';
        const down = el('span', 'slds-icon_container slds-icon-utility-down slds-input__icon slds-input__icon_right bcr-icon');
        down.append(icon(sprite, 'down', 'slds-icon slds-icon_x-small slds-icon-text-default'));
        field.append(down);
      }
    }

    function choose(name) {
      filter[key] = name;
      descriptions.clear(); // relecteurs relus à chaque choix
      close();
      render();
      input.blur();
      applyFilter();
    }

    function close() {
      if (openMenu?.owner === root) closeMenu();
      combo.classList.remove('slds-is-open');
      combo.setAttribute('aria-expanded', 'false');
      input.classList.remove('slds-has-focus');
    }

    function open() {
      closeMenu();
      const r = input.getBoundingClientRect();
      const menu = el('div', 'slds-dropdown slds-dropdown_fluid');
      menu.owner = root;
      menu.style.cssText = `left:${r.left}px;top:${r.bottom + 4}px;min-width:${r.width}px;max-width:${r.width}px`;
      const box = el('div', 'slds-dropdown_length-5');
      box.setAttribute('role', 'listbox');
      const ul = el('ul', 'slds-listbox slds-listbox_vertical');
      ul.setAttribute('role', 'presentation');
      const q = fold(input.value === filter[key] ? '' : input.value);
      const names = reviewers().filter((n) => fold(n).includes(q));
      if (!names.length) {
        const li = el('li', 'slds-listbox__item');
        li.append(el('div', 'slds-media slds-listbox__option slds-listbox__option_plain slds-text-color_weak',
          reviewers().length ? 'Aucun prénom' : 'Aucun prénom : ⚙ sur un déploiement'));
        ul.append(li);
      }
      names.forEach((n, i) => {
        const li = el('li', 'slds-listbox__item');
        li.setAttribute('role', 'presentation');
        const opt = el('div', 'slds-media slds-listbox__option slds-media_small slds-listbox__option_plain');
        opt.setAttribute('role', 'option');
        if (n === filter[key] || (!filter[key] && i === 0)) opt.classList.add('slds-has-focus');
        const fig = el('span', 'slds-media__figure slds-listbox__option-icon');
        const body = el('span', 'slds-media__body');
        const text = el('span', '', n);
        text.title = n;
        body.append(text);
        opt.append(fig, body);
        opt.addEventListener('mouseenter', () => {
          ul.querySelectorAll('.slds-has-focus').forEach((o) => o.classList.remove('slds-has-focus'));
          opt.classList.add('slds-has-focus');
        });
        opt.addEventListener('mousedown', (e) => e.preventDefault()); // garde le focus jusqu'au clic
        opt.addEventListener('click', () => choose(n));
        li.append(opt);
        ul.append(li);
      });
      box.append(ul);
      menu.append(box);
      document.body.append(menu);
      openMenu = menu;
      combo.classList.add('slds-is-open');
      combo.setAttribute('aria-expanded', 'true');
      input.classList.add('slds-has-focus');
    }

    input.addEventListener('focus', () => {
      input.select();
      open();
    });
    input.addEventListener('input', open);
    input.addEventListener('blur', () => {
      close();
      render(); // saisie abandonnée : on réaffiche la valeur retenue
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') input.blur();
      if (e.key === 'Enter') openMenu?.querySelector('.slds-has-focus[role=option]')?.click();
    });
    render();
    return root;
  }

  /** Filtres à droite de Source et Target, plus le compte des lignes gardées. */
  function addFilters(target) {
    const sprite = (target.querySelector('use')?.getAttribute('xlink:href') || '').split('#')[0];
    const count = el('span', 'bcr-count bcr-filter slds-text-color_weak slds-m-horizontal_x-small');
    count.style.whiteSpace = 'nowrap';
    target.after(combobox('Auteur', 'author', sprite), combobox('Relecteur', 'reviewer', sprite), count);
  }

  function applyFilter() {
    const rows = [...document.querySelectorAll('table tbody tr')]
      .map((tr) => ({ tr, a: tr.querySelector('a[href^="/deployments/"]') }))
      .filter((r) => r.a && /^\/deployments\/\d+$/.test(r.a.getAttribute('href')))
      .map((r) => ({ ...r, number: +r.a.getAttribute('href').split('/')[2] }));
    const missing = rows.map((r) => r.number).filter((n) => !descriptions.has(n));
    if (filter.reviewer && missing.length && !fetching) fetchDescriptions(missing).catch((e) => console.warn('[relecteurs]', e));
    let shown = 0;
    let waiting = false;
    for (const r of rows) {
      let keep = !filter.author || fold(author(r.a.textContent)) === fold(filter.author);
      if (keep && filter.reviewer) {
        if (descriptions.has(r.number)) keep = parse(descriptions.get(r.number)).map(fold).includes(fold(filter.reviewer));
        else waiting = true;
      }
      r.tr.style.display = keep ? '' : 'none';
      if (keep) shown++;
    }
    const active = filter.author || filter.reviewer;
    const load = active ? loadMore(rows.length) : 'all';
    if (!active) loadedAt = -1;
    const count = document.querySelector('.bcr-count');
    if (count) {
      count.textContent = !active
        ? ''
        : shown + ' / ' + rows.length + (waiting || load === 'loading' ? ' …' : load === 'limit' ? ' (limite)' : '');
      count.title =
        load === 'limit'
          ? 'Gardées / chargées. Chargement arrêté à ' + LOAD_LIMIT + ' lignes : « View More » pour la suite'
          : 'Gardées / chargées';
    }
  }

  let watched = null; // tableau observé : les lignes de « View More » sont filtrées dès leur insertion

  function watchTable() {
    const table = document.querySelector('section.slds-card table');
    if (!table || table === watched) return;
    watched = table;
    // Seules les lignes ajoutées ou remplacées par Blue Canvas déclenchent : le filtre ne touche qu'aux styles.
    new MutationObserver(() => applyFilter()).observe(table, { childList: true, subtree: true });
  }

  /** Pose les sélecteurs sur une liste de déploiements (rendu asynchrone, re-rendus de Vue). */
  function listTick() {
    const target = [...document.querySelectorAll('.slds-card__header .bc-combobox')].find(
      (c) => c.querySelector('label')?.textContent.trim() === 'Target'
    );
    if (!target) return;
    if (!target.parentElement.querySelector('.bcr-filter')) addFilters(target);
    watchTable();
    applyFilter();
  }

  // --- Routage (SPA) ------------------------------------------------------------------------------

  let route = null;
  let pending = false;

  function tick() {
    const path = location.pathname;
    if (/^\/deployments(\/[a-z]+)?$/.test(path)) listTick();
    const show = path.match(/^\/deployments\/(\d+)$/);
    const form = /^\/deployments\/(create|draft)\//.test(path);
    if (path === route && (pending || panel?.isConnected || !(show || form))) return;
    route = path;
    panel?.remove();
    panel = null;
    if (!show && !form) return;
    pending = true;
    (show ? showPage(+show[1]) : formPage())
      .catch((e) => console.warn('[relecteurs]', e))
      .finally(() => (pending = false));
  }

  setInterval(tick, 1000);
  window.BCReview = { parse, withLine, save: persist, reviewers };
})();
