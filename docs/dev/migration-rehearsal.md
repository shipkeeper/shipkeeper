# Répétition d'une migration sur une copie de la base de production

But : appliquer les migrations en attente d'une nouvelle image à une **copie** de la base d'host-a, dans un
conteneur jetable sans réseau, avant de déployer cette image. La base de production n'est jamais écrite, le
conteneur de production n'est ni arrêté ni redémarré.

Point d'entrée : `node dist/backend/migrate-only.js` (`backend/migrate-only.ts`). Il ne charge que la base et le
logger : ni serveur HTTP, ni planificateur, ni file de hissage, ni appel à Portainer ou à un registre. Il écrit un
relevé avant et un relevé après (lignes JSON `Migrations only: database before` et `... after`) :
`integrityCheck`, `lastMigration`, `deployJobsByStatus`, `deployHistoryByStatus`. Code de sortie 0 seulement si
toutes les migrations sont appliquées et que `integrity_check` rend `ok` après ; 1 sinon (FATAL E008 pour une
migration en échec, qui est alors annulée en entier, enregistrement compris).

## Copie cohérente

Méthode de la sauvegarde du 2026-11-10, la même que la sauvegarde avant migration de `backend/db/backup.ts` :
l'API de sauvegarde en ligne de SQLite (`better-sqlite3`, `.backup()`), exécutée dans le conteneur de production.
Elle copie un instantané cohérent d'une base en WAL, pages encore dans `-wal` comprises, sans arrêter le
service ; une copie de fichier (`cp`, `docker cp` du `.db`) les manquerait.

## Procédure (sur host-a)

Image : l'image **locale** construite sur host-a à partir du commit à déployer, `shipkeeper:<hash>` (hash court
du commit), jamais une image tirée de GHCR. Elle doit être présente avant de commencer (`docker image inspect`).

Les commandes sont dans un script lancé par `bash`, pas collées dans le shell interactif : `set -eu` n'y arrête
que le script, jamais la session SSH, et le code de retour du script est capturé juste après. Les variables
d'environnement passées au conteneur de répétition sont factices : `env.ts` les exige au chargement, et
`--network none` garantit qu'aucune n'est utilisée pour joindre quoi que ce soit.

### 1. Écrire le script

Renseigner `NEW_IMAGE` (ligne 3) avant de lancer.

```sh
cat > ~/shipkeeper-rehearsal.sh <<'EOF'
set -eu
NEW_IMAGE='shipkeeper:<hash>'
PROD=shipkeeper

# 0. Image locale présente et contenant le point d'entrée.
docker image inspect "$NEW_IMAGE" > /dev/null
docker run --rm --network none --entrypoint ls "$NEW_IMAGE" dist/backend/migrate-only.js

# Dossier temporaire privé, supprimé à la sortie quoi qu'il arrive (copie comprise, dans le conteneur aussi).
REH="$(mktemp -d /tmp/shipkeeper-rehearsal.XXXXXX)"
chmod 700 "$REH"
trap 'rm -rf "$REH"; docker exec "$PROD" rm -f /tmp/shipkeeper-rehearsal.db' EXIT

# 1. Copie cohérente de la base de production (lecture seule côté production), par .backup().
docker exec "$PROD" node -e "
  require('better-sqlite3')('/app/data/shipkeeper.db', { readonly: true, fileMustExist: true })
    .backup('/tmp/shipkeeper-rehearsal.db')
    .then(() => process.stdout.write('backup ok\n'), e => { process.stderr.write(String(e) + '\n'); process.exit(1) })
"
docker cp "$PROD:/tmp/shipkeeper-rehearsal.db" "$REH/shipkeeper.db"
docker exec "$PROD" rm -f /tmp/shipkeeper-rehearsal.db
chmod 600 "$REH/shipkeeper.db"

# 2 et 3. Conteneur jetable : sans réseau, sans privilège, la copie seule montée. Relevé avant, migrations,
# relevé après. Son code de sortie est gardé, set -e ne coupe pas le script avant le nettoyage.
if docker run --rm --network none --cap-drop ALL --security-opt no-new-privileges \
  --user "$(id -u):$(id -g)" \
  --entrypoint node \
  -v "$REH:/rehearsal" \
  -e NODE_ENV=production \
  -e DB_PATH=/rehearsal/shipkeeper.db \
  -e DB_BACKUP_BEFORE_MIGRATE=false \
  -e PORTAINER_URL=http://rehearsal.invalid \
  -e PORTAINER_API_KEY=rehearsal \
  -e SHIPKEEPER_STACK_NAME=shipkeeper \
  -e EXCLUDED_STACKS=none \
  -e AUTH_SECRET=rehearsal-only-not-a-secret \
  "$NEW_IMAGE" dist/backend/migrate-only.js
then rc=0
else rc=$?
fi
echo "migrate-only : code de sortie $rc"

# 4. Suppression de la copie (le trap la refait à la sortie), puis vérification.
rm -rf "$REH"
docker exec "$PROD" rm -f /tmp/shipkeeper-rehearsal.db
test ! -e "$REH"
docker exec "$PROD" test ! -e /tmp/shipkeeper-rehearsal.db
echo "copies supprimées (hôte et conteneur de production)"
exit "$rc"
EOF
```

### 2. Le lancer et capturer son code de retour

```sh
bash ~/shipkeeper-rehearsal.sh; rc=$?; echo "répétition : code de retour $rc"
rm -f ~/shipkeeper-rehearsal.sh
```

Le code de retour est celui de `migrate-only` (0 ou 1) quand toutes les étapes ont pu tourner ; tout autre
code non nul vient d'une étape du script (image absente, copie en échec, suppression non vérifiée) et la sortie
dit laquelle. Dans tous les cas, la copie est supprimée par le `trap`.

## Résultat attendu (0024)

- **Avant** :
  - `integrityCheck` : `["ok"]`, et `lastMigration` : `0023_image_digest_cache_remote_tag_digest` ;
  - décompte relevé le 2026-11-15 : jobs `{"error":10,"interrupted":1,"success":44}`, historique `{"error":10,"success":44}`. Il a pu évoluer depuis, et c'est l'égalité avant et après qui compte.
- **Après** :
  - `integrityCheck` : `["ok"]`, et `lastMigration` : `0024_deploy_tracking_states` ;
  - décomptes identiques à ceux d'avant, sauf deux cas, qui n'existaient pas le 2026-11-15 : un job `success` avec `verifying = 1` passe en `unknown`, son historique aussi, et un job `pending` passe en `interrupted`.
- **Sortie** : `migrate-only : code de sortie 0`, `copies supprimées (hôte et conteneur de production)`, puis `répétition : code de retour 0`.

Tout autre résultat, à commencer par un code de retour non nul, bloque le déploiement de la nouvelle image.
