// ==UserScript==
// @name         Blue Canvas : relecteurs (review:)
// @namespace    https://github.com/levy-dmvp/bluecanvas-userscripts
// @version      0.6.4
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
//   - Réglages : onglet ⚙ collé au bord droit de chaque page, ouverts
//     d'eux-mêmes à chaque chargement tant qu'ils ne sont pas remplis : adresse du
//     flux n8n « BlueCanvas - Approbation » et jeton Discord (/bluecanvas), gardés par navigateur
//     (localStorage du site). n8n donne la liste des prénoms et qui est la personne du jeton.
//   - Nouvelle demande (/deployments/create/…) : titre vide pré-rempli « [Prénom] ».
//   - Page d'un déploiement soumis : bloc « Approbations » (qui a approuvé, n8n), Approuver / Retirer ;
//     n8n prévient l'auteur en message privé Discord.
//   - Formulaire de création ou brouillon (/deployments/create/…, /deployments/draft/…, /deployments/<n>
//     d'un brouillon) : la liste « Relecteurs » écrit dans l'éditeur de description ; l'enregistrement reste celui
//     de Blue Canvas, aucun commentaire.
//   - Page d'un déploiement soumis (/deployments/<n> et ses onglets /discussion, /files…) : bloc dans l'en-tête ; « Enregistrer » met à jour la description (mutation
//     native UpdateDeploymentDescription) et poste un commentaire « review: … » pour les seuls relecteurs
//     jamais pingés sur ce déploiement (absents de l'ancienne ligne et des commentaires review:). Retirer
//     quelqu'un ne poste rien.
//   - Liste des déploiements (/deployments, /deployments/<statut>) : filtres « Auteur » (préfixe du titre
//     « [Levy] … ») et « Relecteur » (ligne review: de la description) à droite de Source et Target. Ils
//     masquent les lignes chargées ; « View More » en charge d'autres, filtrées aussitôt.

(function () {
  'use strict';

  // --- Réglages, gardés par navigateur (localStorage du site) ---------------------------------------

  const KEY = 'bcReview.reviewers'; // prénoms lus dans n8n, gardés pour l'affichage hors connexion
  const URL_KEY = 'bcReview.n8nUrl';
  const TOKEN_KEY = 'bcReview.n8nToken';
  const ME_KEY = 'bcReview.me'; // prénom de la personne du jeton, d'après n8n

  function stored(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }

  function store(key, value) {
    if (value === '' || value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  }

  /** Prénoms proposés : la liste de n8n (comptes Discord) ; vide tant que n8n n'a pas répondu. */
  function reviewers() {
    try {
      const list = JSON.parse(stored(KEY, '[]'));
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [];
    }
  }

  const me = () => stored(ME_KEY, '');
  const configured = () => !!(stored(URL_KEY, '') && stored(TOKEN_KEY, ''));

  // --- Cache de l'onglet : dernier état connu d'un déploiement, affiché aussitôt puis relu ----------

  const CACHE_KEY = 'bcReview.cache'; // sessionStorage : numéro → { deployment, approvals, t }
  const CACHE_MAX = 50;

  function cacheAll() {
    try {
      return JSON.parse(sessionStorage.getItem(CACHE_KEY) || '{}') || {};
    } catch (e) {
      return {};
    }
  }

  const cached = (number) => cacheAll()[number] || {};

  /** Met à jour l'entrée d'un numéro ; une clé à undefined l'oublie (JSON.stringify la retire). */
  function remember(number, patch) {
    const all = cacheAll();
    all[number] = { ...all[number], ...patch, t: Date.now() };
    Object.keys(all)
      .sort((a, b) => all[b].t - all[a].t)
      .slice(CACHE_MAX)
      .forEach((k) => delete all[k]);
    try {
      sessionStorage.setItem(CACHE_KEY, JSON.stringify(all));
    } catch (e) {
      // cache facultatif
    }
  }

  const forgetAll = () => sessionStorage.removeItem(CACHE_KEY);

  // --- n8n (flux « BlueCanvas - Approbation ») -----------------------------------------------------

  /** Appelle le webhook n8n ; renvoie sa réponse JSON, lève une erreur lisible sinon. */
  async function api(action, data = {}) {
    const url = stored(URL_KEY, '');
    const token = stored(TOKEN_KEY, '');
    if (!url || !token) throw new Error('adresse n8n ou jeton manquant (⚙ à droite de la page)');
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...data, action, token }),
      });
    } catch (e) {
      throw new Error('n8n injoignable (' + e.message + ')');
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || 'n8n a répondu ' + res.status);
    return json;
  }

  /** Relit dans n8n qui est la personne du jeton et la liste des prénoms. */
  async function refresh() {
    const r = await api('names');
    if (!Array.isArray(r.names) || !r.me) throw new Error('réponse de n8n incomplète');
    localStorage.setItem(KEY, JSON.stringify(r.names));
    store(ME_KEY, r.me || '');
    return r;
  }

  // --- Réglages : onglet flottant + fenêtre ------------------------------------------------------

  let settings = null; // fenêtre ouverte

  function closeSettings() {
    settings?.remove();
    settings = null;
  }

  /**
   * Blue Canvas monte son application sur body et le vide alors : une fenêtre ouverte avant ce montage
   * (ordre variable selon le navigateur) est remise en place, saisie comprise.
   */
  function keepSettings() {
    if (!settings || settings.isConnected) return;
    document.body.append(settings);
    settings.querySelector('input').focus();
  }

  /** Fenêtre de réglages (adresse n8n, jeton), ouverte par l'onglet flottant. */
  function configure() {
    if (settings) return;
    const root = el('div', 'bcr-settings');

    const modal = el('section', 'slds-modal slds-fade-in-open');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'bcr-settings-title');
    modal.style.zIndex = '10001';
    const box = el('div', 'slds-modal__container');
    box.style.maxWidth = '36rem';

    const head = el('header', 'slds-modal__header');
    const title = el('h2', 'slds-modal__title slds-hyphenate', 'Réglages Blue Canvas (script)');
    title.id = 'bcr-settings-title';
    head.append(title);

    const body = el('div', 'slds-modal__content slds-p-around_medium');
    const field = (label, input, help, id) => {
      const wrap = el('div', 'slds-form-element slds-m-bottom_medium');
      const lab = el('label', 'slds-form-element__label', label);
      lab.htmlFor = id || input.id;
      const ctrl = el('div', 'slds-form-element__control');
      ctrl.append(input);
      wrap.append(lab, ctrl);
      if (help) wrap.append(el('div', 'slds-form-element__help', help));
      return wrap;
    };

    const url = el('input', 'slds-input');
    url.id = 'bcr-settings-url';
    url.type = 'url';
    url.spellcheck = false;
    url.value = stored(URL_KEY, '');
    url.placeholder = 'https://…/webhook/bluecanvas-api';

    const token = el('input', 'slds-input');
    token.id = 'bcr-settings-token';
    token.type = 'password';
    token.autocomplete = 'off';
    token.spellcheck = false;
    token.value = stored(TOKEN_KEY, '');
    const reveal = button('Afficher', 'slds-button slds-button_neutral slds-m-left_x-small');
    reveal.addEventListener('click', () => {
      const hidden = token.type === 'password';
      token.type = hidden ? 'text' : 'password';
      reveal.textContent = hidden ? 'Masquer' : 'Afficher';
    });
    const tokenRow = el('div');
    tokenRow.style.cssText = 'display:flex;align-items:center';
    tokenRow.append(token, reveal);

    const status = el('div', 'slds-text-color_weak', me() ? 'Connecté : ' + me() : '');

    body.append(
      field('Adresse n8n', url, 'URL du webhook du flux « BlueCanvas - Approbation ».'),
      field('Jeton', tokenRow, 'Commande /bluecanvas sur Discord, bouton « Recevoir mon jeton par MP ». Il dit qui tu es : ne le partage pas.', token.id),
      status,
    );

    const foot = el('footer', 'slds-modal__footer');
    const cancel = button('Annuler', 'slds-button slds-button_neutral');
    const save = button('Enregistrer', 'slds-button slds-button_brand');
    cancel.addEventListener('click', closeSettings);
    save.addEventListener('click', async () => {
      if (url.value.trim() && !/^https:\/\//i.test(url.value.trim())) {
        status.className = 'slds-text-color_error';
        status.textContent = 'Adresse en https:// obligatoire : le jeton y circule.';
        return;
      }
      try {
        store(URL_KEY, url.value.trim());
        store(TOKEN_KEY, token.value.trim());
        store(ME_KEY, '');
      } catch (e) {
        status.textContent = 'Impossible d\'enregistrer : ' + e.message;
        return;
      }
      forgetAll(); // approbations gardées pour l'ancien jeton
      panel?.remove(); // reconstruit au tick suivant
      if (!configured()) return closeSettings();
      save.disabled = true;
      status.className = 'slds-text-color_weak';
      status.textContent = 'Vérification auprès de n8n…';
      try {
        const r = await refresh();
        status.className = 'slds-text-color_success';
        status.textContent = 'Connecté : ' + r.me + ' (' + (r.names || []).length + ' prénoms)';
        setTimeout(closeSettings, 1200);
      } catch (e) {
        status.className = 'slds-text-color_error';
        status.textContent = 'Enregistré, mais ' + e.message;
        save.disabled = false;
      }
    });
    foot.append(cancel, save);

    box.append(head, body, foot);
    modal.append(box);
    // Clic hors de la fenêtre = Annuler.
    modal.addEventListener('mousedown', (e) => e.target === modal && closeSettings());
    modal.addEventListener('keydown', (e) => e.key === 'Escape' && closeSettings());

    const backdrop = el('div', 'slds-backdrop slds-backdrop_open');
    backdrop.style.zIndex = '10000';
    root.append(modal, backdrop);
    document.body.append(root);
    settings = root;
    url.focus();
  }

  /** Petit onglet collé au bord droit de la page, comme les extensions Salesforce. */
  function settingsTab() {
    if (document.querySelector('.bcr-tab')) return;
    const tab = button('⚙', 'bcr-tab', 'Réglages du script Blue Canvas (adresse n8n, jeton)');
    tab.style.cssText = [
      'position:fixed', 'right:0', 'top:40%', 'z-index:9999',
      'width:1.6rem', 'height:3rem', 'padding:0', 'border:1px solid #c9c9c9', 'border-right:none',
      'border-radius:.5rem 0 0 .5rem', 'background:#0176d3', 'color:#fff', 'font-size:1rem',
      'cursor:pointer', 'opacity:.55', 'box-shadow:0 2px 4px rgba(0,0,0,.2)', 'transition:opacity .15s',
    ].join(';');
    tab.addEventListener('mouseenter', () => (tab.style.opacity = '1'));
    tab.addEventListener('mouseleave', () => (tab.style.opacity = '.55'));
    tab.addEventListener('click', configure);
    document.body.append(tab);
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
      'query($n:Int!){deployment(number:$n){id isDraft title description} deploymentDiscussion(number:$n){body}}',
      { n: number }
    );
    const cur = { ...d.deployment, description: d.deployment.description || '', comments: d.deploymentDiscussion };
    remember(number, { deployment: { isDraft: cur.isDraft, title: cur.title || '', description: cur.description } });
    return cur;
  }

  /** Enregistre la sélection sur un déploiement existant ; renvoie les prénoms pingés par commentaire. */
  async function persist(number, names) {
    const cur = await load(number);
    const pinged = new Set(
      [cur.description, ...cur.comments.map((c) => c.body)].flatMap(parse).map(fold)
    );
    const description = withLine(cur.description, names);
    await gql(
      'mutation($id:ID!,$description:String!){updateDeployment(input:{id:$id,description:$description}){deployment{id}}}',
      { id: cur.id, description }
    );
    remember(number, { deployment: { isDraft: cur.isDraft, title: cur.title || '', description } });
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

  /** Petit spinner SLDS, à la place d'une valeur en cours de chargement. */
  function spinner() {
    const box = el('span');
    box.style.cssText = 'display:inline-block;position:relative;width:1.25rem;height:1rem;vertical-align:middle';
    const s = el('div', 'slds-spinner slds-spinner_xx-small slds-spinner_brand');
    s.setAttribute('role', 'status');
    s.append(el('span', 'slds-assistive-text', 'Chargement'), el('div', 'slds-spinner__dot-a'), el('div', 'slds-spinner__dot-b'));
    box.append(s);
    return box;
  }

  /** Bouton qui ne soumet jamais le formulaire où il se trouve. */
  function button(text, cls, title) {
    const b = el('button', cls, text);
    b.type = 'button';
    if (title) b.title = title;
    return b;
  }

  /** Sprite des icônes utilitaires SLDS de Blue Canvas (nom haché), repris d'une icône de la page. */
  const utilitySprite = () =>
    ([...document.querySelectorAll('use')]
      .map((u) => u.getAttribute('xlink:href') || u.getAttribute('href') || '')
      .find((h) => /#(down|close|chevrondown)$/.test(h)) || '').split('#')[0];

  /**
   * Liste à choix multiples (combobox SLDS) : champ qui filtre les prénoms, options cochées au clic sans
   * fermer la liste, prénoms choisis en pastilles retirables sous le champ. Ordre : celui de la liste.
   */
  function multiSelect(selected, onChange) {
    const list = reviewers();
    const names = [...list, ...selected.filter((n) => !list.includes(n))];
    let picked = names.filter((n) => selected.includes(n));
    const sprite = utilitySprite();

    const root = el('div', 'slds-form-element bcr-multi');
    const control = el('div', 'slds-form-element__control');
    const container = el('div', 'slds-combobox_container slds-has-selection');
    const combo = el('div', 'slds-combobox slds-dropdown-trigger slds-dropdown-trigger_click');
    combo.style.position = 'relative';
    combo.setAttribute('role', 'combobox');
    combo.setAttribute('aria-haspopup', 'listbox');
    combo.setAttribute('aria-expanded', 'false');
    const field = el('div', 'slds-combobox__form-element slds-input-has-icon slds-input-has-icon_right');
    field.setAttribute('role', 'none');
    const input = el('input', 'slds-input slds-combobox__input');
    Object.assign(input, { type: 'text', autocomplete: 'off', placeholder: names.length ? 'Choisir des relecteurs' : 'Aucun prénom : ⚙ à droite de la page' });
    input.setAttribute('role', 'textbox');
    input.disabled = !names.length;
    field.append(input);
    if (sprite) {
      const down = el('span', 'slds-icon_container slds-icon-utility-down slds-input__icon slds-input__icon_right');
      down.append(icon(sprite, 'down', 'slds-icon slds-icon_x-small slds-icon-text-default'));
      field.append(down);
    }

    // Liste dans le bloc (et non dans body) : un clic sur une option reste un clic dans le bloc.
    // Blue Canvas passe ses .slds-dropdown en position fixed : on la ramène sous le champ.
    const drop = el('div', 'slds-dropdown slds-dropdown_length-5 slds-dropdown_fluid');
    drop.style.cssText = 'display:none;position:absolute;top:100%;left:0;right:0;transform:none;margin-top:.125rem';
    const ul = el('ul', 'slds-listbox slds-listbox_vertical');
    ul.setAttribute('role', 'listbox');
    ul.setAttribute('aria-multiselectable', 'true');
    drop.append(ul);
    combo.append(field, drop);
    container.append(combo);

    const pills = el('div', 'slds-listbox_selection-group');
    pills.style.cssText = 'padding:0;height:auto;margin-top:.25rem';
    const pillList = el('ul', 'slds-listbox slds-listbox_horizontal');
    pillList.setAttribute('role', 'listbox');
    pills.append(pillList);
    control.append(container, pills);
    root.append(control);

    function toggle(n) {
      picked = picked.includes(n) ? picked.filter((p) => p !== n) : names.filter((m) => m === n || picked.includes(m));
      renderPills();
      // Options mises à jour sur place : un clic qui remonte au document vise encore un nœud de la page.
      ul.querySelectorAll('[role=option]').forEach((o) => {
        const on = picked.includes(o.dataset.name);
        o.classList.toggle('slds-is-selected', on);
        o.setAttribute('aria-selected', String(on));
      });
      onChange(picked);
    }

    function renderOptions() {
      const q = fold(input.value);
      ul.replaceChildren();
      const shown = names.filter((n) => fold(n).includes(q));
      if (!shown.length) {
        const li = el('li', 'slds-listbox__item');
        li.append(el('div', 'slds-media slds-listbox__option slds-listbox__option_plain slds-text-color_weak', 'Aucun prénom'));
        ul.append(li);
      }
      shown.forEach((n) => {
        const li = el('li', 'slds-listbox__item');
        li.setAttribute('role', 'presentation');
        const on = picked.includes(n);
        const opt = el('div', 'slds-media slds-listbox__option slds-listbox__option_plain slds-media_small' + (on ? ' slds-is-selected' : ''));
        opt.setAttribute('role', 'option');
        opt.setAttribute('aria-selected', String(on));
        opt.dataset.name = n;
        const fig = el('span', 'slds-media__figure slds-listbox__option-icon');
        fig.append(icon(sprite, 'check', 'slds-icon slds-icon_x-small slds-listbox__icon-selected'));
        const body = el('span', 'slds-media__body');
        body.append(el('span', 'slds-truncate', n));
        opt.append(fig, body);
        opt.addEventListener('mouseenter', () => {
          ul.querySelectorAll('.slds-has-focus').forEach((o) => o.classList.remove('slds-has-focus'));
          opt.classList.add('slds-has-focus');
        });
        opt.addEventListener('mousedown', (e) => e.preventDefault()); // garde le focus dans le champ
        opt.addEventListener('click', () => {
          toggle(n);
          if (input.value) (input.value = ''), renderOptions(); // recherche suivante repart de zéro
        });
        li.append(opt);
        ul.append(li);
      });
    }

    function renderPills() {
      pillList.replaceChildren(
        ...picked.map((n) => {
          const li = el('li', 'slds-listbox-item');
          li.setAttribute('role', 'presentation');
          const pill = el('span', 'slds-pill');
          pill.setAttribute('role', 'option');
          pill.append(el('span', 'slds-pill__label', n));
          const x = button(sprite ? '' : '×', 'slds-button slds-button_icon slds-button_icon slds-pill__remove', 'Retirer ' + n);
          if (sprite) x.append(icon(sprite, 'close', 'slds-button__icon'));
          x.addEventListener('mousedown', (e) => e.preventDefault());
          x.addEventListener('click', () => toggle(n));
          pill.append(x);
          li.append(pill);
          return li;
        })
      );
      pills.style.display = picked.length ? '' : 'none';
    }

    function open() {
      renderOptions();
      drop.style.display = 'block';
      combo.classList.add('slds-is-open');
      combo.setAttribute('aria-expanded', 'true');
    }

    function close() {
      drop.style.display = 'none';
      combo.classList.remove('slds-is-open');
      combo.setAttribute('aria-expanded', 'false');
      input.value = '';
    }

    input.addEventListener('focus', open);
    input.addEventListener('click', () => drop.style.display === 'none' && open());
    input.addEventListener('input', open);
    input.addEventListener('blur', close);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') input.blur();
      if (e.key === 'Enter') {
        e.preventDefault(); // champ dans le formulaire de Blue Canvas : Entrée le soumettrait
        const focus = ul.querySelector('.slds-has-focus[role=option]') || ul.querySelector('[role=option]');
        focus?.click();
      }
    });
    renderPills();
    return root;
  }

  /**
   * Bloc « Relecteurs » de l'en-tête d'un déploiement soumis, avec menu déroulant. Description
   * undefined : pas encore lue, bloc avec spinner remplacé à l'arrivée des données.
   */
  function headerBlock(number, description) {
    const loading = description === undefined;
    const current = loading ? [] : parse(description);
    const li = el('li', 'slds-page-header__detail-block');
    li.style.position = 'relative';
    li.append(el('div', 'slds-text-title slds-truncate', 'Relecteurs'));
    const value = el('span', 'inline-flex items-center');
    const summary = el(
      'span',
      (current.length ? '' : 'slds-text-color_weak ') + 'bcr-summary',
      loading ? '' : current.join(', ') || '—'
    );
    if (loading) summary.append(spinner());
    const edit = button(
      '✎',
      'slds-button slds-button_icon slds-button_icon-border slds-button_icon-x-small slds-m-left_xx-small',
      'Choisir les relecteurs'
    );
    edit.disabled = loading;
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
      multiSelect(current, (names) => {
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
      if (!e.composedPath().includes(li)) menu.style.display = 'none';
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

  const when = (iso) => {
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  };

  /**
   * Bloc « Approbations » de l'en-tête : qui a approuvé (n8n), et bouton Approuver / Retirer.
   * title() : titre connu au moment du clic (lu dans le MP n8n) ; status : appel « status » déjà lancé.
   * Le dernier état gardé s'affiche aussitôt, bouton inactif jusqu'à la réponse de n8n.
   */
  function approvalsBlock(number, title, status) {
    const li = el('li', 'slds-page-header__detail-block bcr-approvals');
    li.append(el('div', 'slds-text-title slds-truncate', 'Approbations'));
    const value = el('span', 'inline-flex items-center');
    const summary = el('span', 'slds-text-color_weak');
    summary.append(spinner());
    summary.style.whiteSpace = 'nowrap';
    const act = button('', 'slds-button slds-button_neutral slds-button_small slds-m-left_x-small');
    act.style.display = 'none';
    value.append(summary, act);
    li.append(value);

    let mine = false;
    const show = (list, fresh) => {
      mine = list.some((a) => a.me);
      summary.className = list.length ? 'slds-text-color_success' : 'slds-text-color_weak';
      summary.textContent = list.length ? '✅ ' + list.map((a) => a.name).join(', ') : 'Aucune';
      summary.title = list.map((a) => a.name + (a.at ? ' : ' + when(a.at) : '')).join('\n');
      act.textContent = mine ? 'Retirer' : 'Approuver';
      act.title = mine ? 'Retirer mon approbation' : 'Approuver ce déploiement en mon nom';
      act.className = 'slds-button slds-button_small slds-m-left_x-small ' + (mine ? 'slds-button_neutral' : 'slds-button_brand');
      act.style.display = '';
      act.disabled = !fresh;
    };
    const fail = (e) => {
      summary.className = 'slds-text-color_error';
      summary.textContent = e.message;
      act.disabled = false;
    };
    // Réponses dans l'ordre des appels : un « status » parti avant un clic ne réécrit pas son résultat.
    let sent = 0;
    let applied = 0;
    const handle = (request) => {
      const id = ++sent;
      return request
        .then((r) => {
          const list = r.approvals?.[number];
          if (!Array.isArray(list)) throw new Error('réponse de n8n incomplète');
          if (id < applied) return;
          applied = id;
          remember(number, { approvals: list });
          show(list, true);
        })
        .catch((e) => {
          if (id < applied) return;
          applied = id;
          remember(number, { approvals: undefined });
          fail(e);
        });
    };
    const call = (action) => handle(api(action, { deployment: number, deployments: [number], title: title() }));

    if (!configured()) {
      summary.textContent = '⚙ à régler (à droite de la page)';
    } else {
      const known = cached(number).approvals;
      if (Array.isArray(known)) show(known, false);
      handle(status || api('status', { deployment: number, deployments: [number] }));
    }
    act.addEventListener('click', () => {
      act.disabled = true;
      summary.replaceChildren(spinner());
      call(mine ? 'unapprove' : 'approve');
    });
    return li;
  }

  /** Champ « Relecteurs » sous la description d'un formulaire (création, brouillon). */
  function formBlock(ed) {
    const box = el('div', 'slds-form-element slds-m-top_x-small');
    box.append(el('span', 'slds-form-element__label', 'Relecteurs'));
    box.append(multiSelect(parse(editorText(ed)), (names) => writeEditor(ed, names)));
    return box;
  }

  /**
   * Attend un élément de la page (rendu asynchrone de Blue Canvas), dès la mutation qui l'ajoute ;
   * null si alive() devient faux (page quittée).
   */
  function waitFor(find, alive) {
    return new Promise((done) => {
      const finish = (v) => {
        obs.disconnect();
        clearInterval(t);
        done(v);
      };
      const check = () => {
        if (!alive()) return finish(null);
        const found = find();
        if (found) finish(found);
      };
      const obs = new MutationObserver(check);
      obs.observe(document.body, { childList: true, subtree: true });
      const t = setInterval(check, 250); // repli : propriété posée sans mutation (éditeur tiptap)
      check();
    });
  }

  /**
   * Page d'un déploiement : GraphQL, n8n et l'attente de l'en-tête partent ensemble. Les blocs sont
   * posés dès que l'en-tête existe, avec le dernier état connu de l'onglet ou un spinner, puis remplis.
   */
  async function showPage(number, alive) {
    const known = cached(number).deployment;
    let draft = false;
    let title = known?.title || '';
    let description = known?.description; // undefined : pas encore lue
    const data = load(number);
    const status = configured() ? api('status', { deployment: number, deployments: [number] }) : null;
    status?.catch(() => {}); // consommé par le bloc ; ignoré si la page n'en a pas

    let shown; // description affichée par le bloc posé
    const place = () =>
      waitFor(() => document.querySelector('.slds-page-header__detail-row'), () => alive() && !draft).then((row) => {
        if (!row) return;
        shown = description;
        panel = headerBlock(number, shown);
        row.append(panel);
        const approvals = approvalsBlock(number, () => title, status);
        row.append(approvals);
        // Retiré avec le bloc Relecteurs : les deux sont reconstruits ensemble au tick suivant.
        new MutationObserver((_, obs) => {
          if (!panel?.isConnected) approvals.remove(), obs.disconnect();
        }).observe(row, { childList: true });
      });
    // Connu comme brouillon : on attend GraphQL (il a pu être soumis depuis) avant de poser quoi que ce soit.
    let placed = known?.isDraft ? null : place();

    let cur;
    try {
      cur = await data;
    } catch (e) {
      await placed;
      const summary = alive() && shown === undefined && panel?.querySelector('.bcr-summary');
      if (summary) (summary.className = 'slds-text-color_error bcr-summary'), (summary.textContent = 'Erreur : ' + e.message);
      throw e;
    }
    if (!alive()) return; // page quittée pendant la lecture
    if (cur.isDraft) {
      draft = true;
      panel?.remove();
      panel = null;
      return formPage(alive);
    }
    title = cur.title || '';
    description = cur.description;
    await (placed || (placed = place()));
    if (!alive() || !panel?.isConnected || shown === description) return;
    const next = headerBlock(number, description);
    shown = description;
    panel.replaceWith(next);
    panel = next;
  }

  async function formPage(alive) {
    const ed = await waitFor(editor, alive);
    const field = ed?.options.element.closest('.slds-form-element');
    if (!field || !alive()) return;
    panel = formBlock(ed);
    field.after(panel);
    if (location.pathname.startsWith('/deployments/create/')) prefixTitle();
  }

  /**
   * Nouvelle demande : titre pré-rempli « [Prénom] », seule trace de l'auteur sur le compte partagé
   * (lue par les filtres de la liste et par n8n). Seulement si le titre est vide.
   */
  function prefixTitle() {
    const name = me();
    const input = document.querySelector('input[placeholder="Deployment Title"]');
    if (!name || !input || input.value.trim()) return;
    // v-model de Blue Canvas : passer par le setter natif puis l'événement input.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '[' + name + '] ');
    input.dispatchEvent(new Event('input', { bubbles: true }));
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
          reviewers().length ? 'Aucun prénom' : 'Aucun prénom : ⚙ à droite de la page'));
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
      const text = !active
        ? ''
        : shown + ' / ' + rows.length + (waiting || load === 'loading' ? ' …' : load === 'limit' ? ' (limite)' : '');
      // Réécrire le même texte serait une mutation : l'observateur de la page relancerait le tick.
      if (count.textContent !== text) count.textContent = text;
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
  let runs = 0; // numéro de la dernière construction : une plus ancienne encore en attente n'accroche rien

  /** Onglets d'un déploiement (/deployments/<n>/discussion, /files…) : même page, même en-tête. */
  const routeKey = (path) => path.replace(/^(\/deployments\/\d+)\/.*$/, '$1');

  function tick() {
    settingsTab();
    keepSettings();
    const path = location.pathname;
    const key = routeKey(path);
    if (/^\/deployments(\/[a-z]+)?$/.test(path)) listTick();
    const show = key.match(/^\/deployments\/(\d+)$/);
    const form = /^\/deployments\/(create|draft)\//.test(path);
    if (key === route && (pending || panel?.isConnected || !(show || form))) return;
    route = key;
    panel?.remove();
    panel = null;
    const run = ++runs;
    if (!show && !form) return;
    const alive = () => run === runs && routeKey(location.pathname) === key;
    pending = true;
    (show ? showPage(+show[1], alive) : formPage(alive))
      .catch((e) => console.warn('[relecteurs]', e))
      .finally(() => run === runs && (pending = false));
  }

  // Tick au plus une fois par image, dès qu'une navigation ou un rendu de Blue Canvas a lieu. Onglet
  // masqué : pas d'image, setTimeout à la place.
  let queued = false;
  function schedule() {
    if (queued) return;
    queued = true;
    (document.hidden ? setTimeout : requestAnimationFrame)(() => {
      queued = false;
      tick();
    });
  }

  // Navigation de la SPA : la lecture GraphQL part avant même le rendu de la nouvelle page.
  for (const m of ['pushState', 'replaceState']) {
    const native = history[m];
    history[m] = function () {
      const r = native.apply(this, arguments);
      schedule();
      return r;
    };
  }
  addEventListener('popstate', schedule);
  new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  // Filet : relance de « View More » sans réponse (loadMore) et tout changement sans mutation.
  setInterval(schedule, 1000);

  // Une relecture par chargement de page : prénoms et identité suivent la liste de n8n. Sans adresse
  // ou jeton, rien ne marche : la fenêtre de réglages s'ouvre d'elle-même à chaque chargement.
  if (configured()) refresh().catch((e) => console.warn('[relecteurs] n8n :', e.message));
  else configure();
  schedule();
  window.BCReview = { parse, withLine, save: persist, reviewers, me };
})();
