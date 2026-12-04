// ==UserScript==
// @name         Blue Canvas : relecteurs (review:)
// @namespace    https://github.com/levy-dmvp/bluecanvas-userscripts
// @version      0.3.0
// @author       Levy Naly
// @description  Cases « Relecteurs » qui lisent et écrivent la ligne « review: Prénom, Prénom » de la description d'un déploiement Blue Canvas.
// @match        https://*.bluecanvas.io/*
// @updateURL    https://raw.githubusercontent.com/levy-dmvp/bluecanvas-userscripts/main/bluecanvas-review.user.js
// @downloadURL  https://raw.githubusercontent.com/levy-dmvp/bluecanvas-userscripts/main/bluecanvas-review.user.js
// @noframes
// @grant        none
// ==/UserScript==
//
// La ligne review: est faite pour être lue par un webhook Blue Canvas (deployments/created,
// deployments/validating, deployments/commented), qui prévient les relecteurs (Discord…).
//   - Prénoms proposés : bouton ⚙ du bloc « Relecteurs », une liste par navigateur (localStorage du site).
//   - Formulaire de création ou brouillon (/deployments/create/…, /deployments/draft/…, /deployments/<n>
//     d'un brouillon) : les cases écrivent dans l'éditeur de description ; l'enregistrement reste celui
//     de Blue Canvas, aucun commentaire.
//   - Page d'un déploiement soumis (/deployments/<n>) : bloc dans l'en-tête ; « Enregistrer » met à jour la description (mutation
//     native UpdateDeploymentDescription) et poste un commentaire « review: … » pour les seuls relecteurs
//     jamais pingés sur ce déploiement (absents de l'ancienne ligne et des commentaires review:). Retirer
//     quelqu'un ne poste rien.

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

  // --- Routage (SPA) ------------------------------------------------------------------------------

  let route = null;
  let pending = false;

  function tick() {
    const path = location.pathname;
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
