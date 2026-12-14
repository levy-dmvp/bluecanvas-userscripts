# Blue Canvas userscripts

Scripts [Tampermonkey](https://www.tampermonkey.net/) pour [Blue Canvas](https://bluecanvas.io).

## Relecteurs (`bluecanvas-review.user.js`)

Sur un compte Blue Canvas partagé, on ne peut ni assigner un relecteur ni mentionner quelqu'un.
Convention de remplacement : une ligne `review: Prénom, Prénom` dans la description du déploiement
(ou dans un commentaire). Un webhook Blue Canvas branché sur un outil d'alerte (n8n, Discord…) lit
cette ligne et prévient les personnes citées.

Le script ajoute un bloc « Relecteurs », une liste à choix multiples (saisie pour filtrer les prénoms,
prénoms choisis en pastilles retirables) : dans l'en-tête d'un déploiement (à côté de Status, From,
To…, bouton ✎) et sous la description des formulaires de création et des brouillons.

- **Création et brouillons** : la liste écrit la ligne `review:` dans l'éditeur de description.
  On enregistre ensuite avec les boutons habituels de Blue Canvas.
- **Déploiement soumis** : « Enregistrer » réécrit la ligne dans la description, puis poste un
  commentaire `review: …` pour les seules personnes ajoutées qui n'ont encore jamais été citées sur ce
  déploiement (ni dans la ligne, ni dans un commentaire `review:`). Retirer quelqu'un ne poste rien.
  Le commentaire sert d'alerte : Blue Canvas n'envoie aucun webhook quand une description change.
- À l'ouverture, la liste reprend la ligne `review:` déjà présente. Le reste de la description
  n'est jamais modifié.
- **Affichage** : les blocs « Relecteurs » et « Approbations » apparaissent en même temps que l'en-tête
  de Blue Canvas, avec un petit spinner le temps que les données arrivent. Un déploiement déjà ouvert
  dans l'onglet affiche aussitôt son dernier état connu, relu en arrière-plan ; le bouton
  « Approuver » / « Retirer » reste grisé jusqu'à la réponse de n8n.
- **Nouvelle demande** : titre vide pré-rempli `[Prénom] `, d'après le jeton.
- **Approbations** (en-tête d'un déploiement soumis) : qui a approuvé, date au survol, bouton
  « Approuver » / « Retirer ». Les approbations sont gardées par n8n, au nom de la personne du jeton
  (le compte Blue Canvas partagé ne permet qu'une approbation native). n8n envoie un message privé
  Discord à l'auteur (préfixe du titre). Aucune règle : qui doit approuver reste une règle d'équipe.
- **Liste des déploiements** (toutes les vues : All Open, Validated…) : deux filtres « Auteur » et
  « Relecteur » à droite de Source et Target, avec les prénoms de n8n. Auteur = préfixe du titre
  (`[Levy] …`, `[ OLIVIER ] …`), seule trace de l'auteur sur un compte partagé ; Relecteur = ligne
  `review:` de la description, lue en une requête pour les lignes affichées. Blue Canvas ne sait pas
  filtrer par personne : tant qu'un filtre est actif, le script clique lui-même sur « View More »
  jusqu'à tout charger, au plus 200 lignes (vues « All Requests », « Deployed » : plusieurs milliers),
  et masque celles qui ne correspondent pas. Compteur « gardées / chargées », « (limite) » quand
  l'arrêt à 200 laisse des demandes non chargées ; « View More » à la main pour la suite.

### Installation

Sur Discord, la commande `/bluecanvas` donne tout (réponse visible de toi seul) : liens, adresse n8n,
bouton pour recevoir ton jeton en MP.

1. Installer l'extension [Tampermonkey](https://www.tampermonkey.net/).
2. Ouvrir
   [bluecanvas-review.user.js](https://raw.githubusercontent.com/levy-dmvp/bluecanvas-userscripts/main/bluecanvas-review.user.js)
   et cliquer « Installer ». Tampermonkey vérifie ensuite lui-même les nouvelles versions.
3. Sur Discord, `/bluecanvas` puis « Recevoir mon jeton par MP ». En redemander un remplace l'ancien.
4. Onglet ⚙ collé au bord droit de la page Blue Canvas :
   - **Adresse n8n** : URL du webhook du flux « BlueCanvas - Approbation » (`…/webhook/bluecanvas-api`) ;
   - **Jeton** : celui de l'étape 3 (champ masqué, bouton « Afficher »).

   « Enregistrer » vérifie auprès de n8n et affiche « Connecté : Prénom ». Les deux sont gardés dans
   ce navigateur seulement (localStorage du site Blue Canvas). Tant que l'un des deux manque, la
   fenêtre de réglages s'ouvre d'elle-même à chaque chargement de page (« Annuler » la ferme jusqu'au
   prochain).

La liste des prénoms vient de n8n (table prénom → comptes Discord du flux) : plus rien à saisir, et
seuls des prénoms connus de l'alerte sont proposés.

Le script s'active sur `https://*.bluecanvas.io/*` et appelle l'API GraphQL de Blue Canvas avec la
session déjà ouverte : aucun jeton Blue Canvas à saisir.

### Publier une nouvelle version

Incrémenter `@version` dans l'en-tête, puis pousser sur `main`. Sans changement de `@version`,
Tampermonkey ne propose pas la mise à jour.
