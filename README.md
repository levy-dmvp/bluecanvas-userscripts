# Blue Canvas userscripts

Scripts [Tampermonkey](https://www.tampermonkey.net/) pour [Blue Canvas](https://bluecanvas.io).

## Relecteurs (`bluecanvas-review.user.js`)

Sur un compte Blue Canvas partagé, on ne peut ni assigner un relecteur ni mentionner quelqu'un.
Convention de remplacement : une ligne `review: Prénom, Prénom` dans la description du déploiement
(ou dans un commentaire). Un webhook Blue Canvas branché sur un outil d'alerte (n8n, Discord…) lit
cette ligne et prévient les personnes citées.

Le script ajoute un bloc « Relecteurs » à cases à cocher : dans l'en-tête d'un déploiement (à côté
de Status, From, To…, bouton ✎) et sous la description des formulaires de création et des brouillons.

- **Création et brouillons** : les cases écrivent la ligne `review:` dans l'éditeur de description.
  On enregistre ensuite avec les boutons habituels de Blue Canvas.
- **Déploiement soumis** : « Enregistrer » réécrit la ligne dans la description, puis poste un
  commentaire `review: …` pour les seules personnes ajoutées qui n'ont encore jamais été citées sur ce
  déploiement (ni dans la ligne, ni dans un commentaire `review:`). Retirer quelqu'un ne poste rien.
  Le commentaire sert d'alerte : Blue Canvas n'envoie aucun webhook quand une description change.
- À l'ouverture, les cases reprennent la ligne `review:` déjà présente. Le reste de la description
  n'est jamais modifié.
- **Liste des déploiements** (toutes les vues : All Open, Validated…) : deux filtres « Auteur » et
  « Relecteur » à droite de Source et Target, avec les prénoms de ⚙. Auteur = préfixe du titre
  (`[Levy] …`, `[ OLIVIER ] …`), seule trace de l'auteur sur un compte partagé ; Relecteur = ligne
  `review:` de la description, lue en une requête pour les lignes affichées. Blue Canvas ne sait pas
  filtrer par personne : tant qu'un filtre est actif, le script clique lui-même sur « View More »
  jusqu'à tout charger, au plus 200 lignes (vues « All Requests », « Deployed » : plusieurs milliers),
  et masque celles qui ne correspondent pas. Compteur « gardées / chargées », « (limite) » quand
  l'arrêt à 200 laisse des demandes non chargées ; « View More » à la main pour la suite.

### Installation

1. Installer l'extension Tampermonkey.
2. Ouvrir
   [bluecanvas-review.user.js](https://raw.githubusercontent.com/levy-dmvp/bluecanvas-userscripts/main/bluecanvas-review.user.js)
   et cliquer « Installer ». Tampermonkey vérifie ensuite lui-même les nouvelles versions.
3. Bouton ⚙ du bloc « Relecteurs » : saisir les prénoms proposés, séparés par des
   virgules. La liste est gardée dans le navigateur ; utiliser la même graphie que l'outil d'alerte.

Le script s'active sur `https://*.bluecanvas.io/*` et appelle l'API GraphQL de Blue Canvas avec la
session déjà ouverte : aucun jeton à saisir.

### Publier une nouvelle version

Incrémenter `@version` dans l'en-tête, puis pousser sur `main`. Sans changement de `@version`,
Tampermonkey ne propose pas la mise à jour.
