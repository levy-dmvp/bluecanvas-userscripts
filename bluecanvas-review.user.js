// ==UserScript==
// @name         Blue Canvas : relecteurs (review:)
// @namespace    https://github.com/levy-dmvp/bluecanvas-userscripts
// @version      0.2.1
// @author       Levy Naly
// @description  Cases « Relecteurs » qui lisent et écrivent la ligne « review: Prénom, Prénom » de la description d'un déploiement Blue Canvas.
// @match        https://*.bluecanvas.io/*
// @updateURL    https://raw.githubusercontent.com/levy-dmvp/bluecanvas-userscripts/main/bluecanvas-review.user.js
// @downloadURL  https://raw.githubusercontent.com/levy-dmvp/bluecanvas-userscripts/main/bluecanvas-review.user.js
// @noframes
// @grant        none
// ==/UserScript==
//
// La ligne review: est faite pour être lue par un webhook Blue Canvas (deployments/created et
// deployments/commented), qui prévient les relecteurs (Discord…).
//   - Prénoms proposés : bouton ⚙ du panneau, une liste par navigateur (localStorage du site).
//   - Formulaire de création ou brouillon (/deployments/create/…, /deployments/draft/…, /deployments/<n>
//     d'un brouillon) : les cases écrivent dans l'éditeur de description ; l'enregistrement reste celui
//     de Blue Canvas, aucun commentaire.
//   - Page d'un déploiement soumis (/deployments/<n>) : « Enregistrer » met à jour la description (mutation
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
  async function save(number, names) {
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

  // --- Panneau ------------------------------------------------------------------------------------

  let panel = null;

  function render(selected, onChange, footer) {
    panel?.remove();
    panel = document.createElement('div');
    panel.style.cssText =
      'position:fixed;left:12px;bottom:64px;z-index:9999;background:#fff;border:1px solid #c9c9c9;' +
      'border-radius:6px;padding:8px 10px;font:13px/1.4 sans-serif;box-shadow:0 2px 6px rgba(0,0,0,.15);max-width:260px';
    const title = document.createElement('div');
    title.textContent = 'Relecteurs ';
    title.style.cssText = 'font-weight:bold;margin-bottom:4px';
    const gear = document.createElement('button');
    gear.textContent = '⚙';
    gear.title = 'Modifier la liste des prénoms';
    gear.style.cssText = 'border:0;background:none;cursor:pointer;padding:0 2px';
    gear.addEventListener('click', configure);
    title.append(gear);
    panel.append(title);
    const list = reviewers();
    if (!list.length) {
      const hint = document.createElement('div');
      hint.textContent = '⚙ pour saisir les prénoms';
      hint.style.color = '#555';
      panel.append(hint);
    }
    const names = [...list, ...selected.filter((n) => !list.includes(n))];
    const boxes = names.map((n) => {
      const label = document.createElement('label');
      label.style.cssText = 'display:inline-block;margin-right:10px;white-space:nowrap;cursor:pointer';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = n;
      cb.checked = selected.includes(n);
      cb.style.marginRight = '3px';
      label.append(cb, n);
      panel.append(label);
      return cb;
    });
    const picked = () => boxes.filter((b) => b.checked).map((b) => b.value);
    boxes.forEach((b) => b.addEventListener('change', () => onChange(picked())));
    if (footer) panel.append(footer(picked));
    document.body.append(panel);
  }

  function showPage(number) {
    const status = document.createElement('div');
    status.style.cssText = 'margin-top:6px;color:#555';
    let btn = null;
    const footer = (picked) => {
      const wrap = document.createElement('div');
      wrap.style.marginTop = '6px';
      btn = document.createElement('button');
      btn.textContent = 'Enregistrer';
      btn.disabled = true;
      btn.style.cssText = 'padding:2px 10px;cursor:pointer';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        status.textContent = 'Enregistrement…';
        try {
          const added = await save(number, picked());
          status.textContent = added.length ? 'Enregistré, ping : ' + added.join(', ') : 'Enregistré, aucun ping';
          setTimeout(() => location.reload(), 1200);
        } catch (e) {
          status.textContent = 'Erreur : ' + e.message;
          btn.disabled = false;
        }
      });
      wrap.append(btn, status);
      return wrap;
    };
    pending = true;
    load(number)
      .then((cur) => {
        if (location.pathname !== '/deployments/' + number) return;
        // Un brouillon s'ouvre en formulaire : écrire par l'API serait écrasé par son enregistrement.
        if (cur.isDraft) return waitEditor();
        render(parse(cur.description), () => {
          btn.disabled = false;
          status.textContent = '';
        }, footer);
      })
      .catch((e) => console.warn('[relecteurs]', e))
      .finally(() => (pending = false));
  }

  function waitEditor() {
    const path = location.pathname;
    return new Promise((done) => {
      const t = setInterval(() => {
        if (location.pathname !== path || formPage()) clearInterval(t), done();
      }, 500);
    });
  }

  function formPage() {
    const ed = editor();
    if (!ed) return false;
    render(parse(editorText(ed)), (names) => writeEditor(ed, names));
    return true;
  }

  // --- Routage (SPA) ------------------------------------------------------------------------------

  let route = null;
  let pending = false;

  function tick() {
    const path = location.pathname;
    const show = path.match(/^\/deployments\/(\d+)$/);
    const form = /^\/deployments\/(create|draft)\//.test(path);
    if (path === route && (pending || panel?.isConnected || !(show || form))) return;
    if (form && !editor()) return; // éditeur pas encore monté : on réessaie au tick suivant
    route = path;
    panel?.remove();
    panel = null;
    if (show) showPage(+show[1]);
    else if (form) formPage();
  }

  setInterval(tick, 1000);
  window.BCReview = { parse, withLine, save, reviewers };
})();
