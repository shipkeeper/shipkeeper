# Retour arrière manuel

ShipKeeper ne revient pas en arrière tout seul. Avant chaque hissage, il journalise pour chaque service à mettre
à jour une référence de l'image qui tourne : `depot@sha256:…` (`previousImage`). Elle permet de remettre
l'ancienne version à la main, depuis Portainer, **si le registre sert encore ce digest**.

## Ce qui est journalisé

Une ligne `info` par service à mettre à jour, juste avant l'envoi du redéploiement à Portainer :

```json
{"stackName":"app","service":"web","image":"ghcr.io/acme/app:latest","previousImage":"ghcr.io/acme/app@sha256:…","source":"repo-digests"}
```

- `previousImage` vient des `RepoDigests` de l'image, pour le même dépôt : le digest sous lequel le registre a
  servi l'image.
- À défaut (`source: "manifest-descriptor"`), ShipKeeper reprend le digest du manifeste de plateforme
  (`ImageManifestDescriptor`, présent sur un hôte en containerd image store).
- Sinon `previousImage` vaut `null`, avec un avertissement : l'image n'est pas adressable par digest (image
  construite sur l'hôte, par exemple).

Aucune variable d'environnement n'est lue ni journalisée : seul le champ `RepoDigests` de l'inspection de
l'image est retenu. Une lecture en échec ne bloque jamais le hissage.

## previousImage n'est utilisable que si le registre sert encore ce digest

Après une mise à jour, l'ancien digest n'a souvent plus de tag. Qu'il reste téléchargeable dépend du registre et
de la politique de l'éditeur (rétention, suppression des versions sans tag, dépôt supprimé) : rien ne le garantit.
Un registre de test qui supprime les manifestes sans tag a rendu `previousImage` inutilisable dès le hissage
(banc du 2026-12-07).

Avant de s'en servir, vérifier que le registre le sert encore :

```bash
docker manifest inspect <previousImage>
```

S'il n'existe plus, utiliser à la place le tag de version précédent publié par l'éditeur (par exemple
`ghcr.io/acme/app:1.4.2`), s'il existe.

## Procédure

1. Retrouver la ligne du hissage :
   ```bash
   docker logs shipkeeper 2>&1 | grep 'Rollback reference before hoist'
   ```
2. Vérifier la référence : `docker manifest inspect <previousImage>` (voir ci-dessus).
3. Dans Portainer : **Stacks** → la stack → **Editor**.
4. Remplacer l'`image:` du service par la valeur de `previousImage`, par exemple
   `image: ghcr.io/acme/app@sha256:…`. Les variables de la stack restent celles affichées dans l'éditeur : ne
   pas y toucher.
5. **Update the stack**. Portainer tire l'image par son digest si elle n'est plus sur l'hôte, et recrée le
   conteneur.
6. Dans ShipKeeper, le service apparaît « Non surveillée », raison « Épinglée par digest » : une image
   épinglée par digest n'est jamais comparée au registre ni proposée au hissage.
7. Pour reprendre le suivi, remettre le tag d'origine dans l'éditeur une fois la version corrigée publiée.

## Limites

- Un retour arrière ne restaure pas les données. Une mise à jour peut modifier les données d'un service (migration
  de base, format de fichiers) d'une façon que l'ancienne version ne sait pas relire : sauvegarder les volumes
  avant une mise à jour importante.
- Seuls les services à mettre à jour au moment du hissage sont journalisés.
- Ces lignes vivent dans le journal du conteneur ShipKeeper et disparaissent quand il est recréé (mise à jour de
  ShipKeeper, auto-hissage compris). L'historique des hissages garde le digest précédent : page **Logs**, ligne
  du hissage dépliée, champ `image_before` (`sha256:…` du premier service de la stack, à préfixer par le dépôt de
  l'image). Il vaut `null` quand Docker ne fournit pas le digest de manifeste des conteneurs (hôte sans containerd
  image store), et l'historique est purgé après la durée de **Paramètres > Rétention des logs** (90 jours par
  défaut).
