# Favicons

Source unique : `frontend/public/anchor.svg`. Vite copie `frontend/public/` tel quel dans
`dist/public/` : ne pas y mettre de documentation, elle serait servie en production.

| Fichier | Taille | Rôle |
|---|---|---|
| `anchor.svg` | vectoriel | Icône prioritaire des navigateurs qui gèrent le SVG |
| `favicon-32x32.png` | 32×32, fond transparent | Secours pour les autres navigateurs |
| `apple-touch-icon.png` | 180×180, fond `#060e18` | Écran d'accueil iOS, qui remplit la transparence en noir |

## Régénérer les PNG

Après toute modification de `anchor.svg`, depuis la racine du dépôt. Outil :
[`@resvg/resvg-js-cli`](https://www.npmjs.com/package/@resvg/resvg-js-cli) **2.6.2-beta.1**, seule
version publiée, lancé par `npx` sans dépendance à ajouter au projet.

```bash
npx --yes @resvg/resvg-js-cli@2.6.2-beta.1 --fit-width 32 frontend/public/anchor.svg frontend/public/favicon-32x32.png
npx --yes @resvg/resvg-js-cli@2.6.2-beta.1 --fit-width 180 --background '#060e18' frontend/public/anchor.svg frontend/public/apple-touch-icon.png
```

Le fond `#060e18` est le token `color-surface-deep` de `frontend/src/index.css`, aussi utilisé par
`theme-color` dans `frontend/index.html`.

## Règles pour `anchor.svg`

- Le fichier doit rester du XML bien formé : un navigateur rejette sans le signaler un SVG invalide,
  même servi en `200 image/svg+xml`. `backend/__tests__/favicon.test.ts` le vérifie.
- Pas de double tiret dans un commentaire XML : pour citer un token CSS, écrire son nom sans le
  préfixe (`color-amber`).
- Pas de déclaration `<?xml ?>` après le commentaire de licence : elle doit être tout au début du
  fichier, ou absente.

## Ordre des balises dans `index.html`

Le PNG (`sizes="32x32"`) est déclaré avant le SVG (`sizes="any"`) : un navigateur qui gère le SVG
le choisit, les autres retiennent le PNG. `backend/__tests__/favicon.test.ts` vérifie cet ordre.
