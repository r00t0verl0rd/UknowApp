#!/usr/bin/env bash
# Run only on the UknowApp test VPS, as root.
set -Eeuo pipefail
umask 077

REPO=r00t0verl0rd/UknowApp
APP=/root/UknowApp
HOST=45.12.237.219
ACCOUNT=uknow-cd-trigger
HOME_CD=/var/lib/uknowapp-trigger
KEY=/root/.ssh/uknowapp-cd-actions

[[ $EUID -eq 0 && $(hostname -s) == ewyjrygeft ]] || {
    echo 'Wrong host or user. Run on the UknowApp test VPS as root.' >&2
    exit 1
}
cd "$APP"
[[ $(git branch --show-current) == main ]]
grep -qx 'DOMAIN=test.uknowschool.ru' /usr/local/sbin/uknowapp-cd
systemctl cat uknowapp-cd.service >/dev/null
test -f /etc/ssh/ssh_host_ed25519_key.pub
test -f "$APP/docker-compose.override.yml"

if ! command -v gh >/dev/null || ! command -v sudo >/dev/null; then
    apt-get update
    apt-get install -y gh sudo
fi
command -v visudo >/dev/null
command -v ssh >/dev/null
command -v ssh-keygen >/dev/null
command -v curl >/dev/null

# Isolate the temporary GitHub login from the server's deployment credentials.
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
export GH_CONFIG_DIR="$WORK/gh"
export GH_HOST=github.com
export GIT_CONFIG_GLOBAL="$WORK/gitconfig"
unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN
mkdir -m 700 "$GH_CONFIG_DIR"

echo 'Open https://github.com/login/device on your computer when prompted.'
echo 'Sign in as the GitHub account that administers UknowApp.'
GH_LOGIN_ARGS=(auth login --hostname github.com --git-protocol https --web)
if gh auth login --help | grep -q -- '--insecure-storage'; then
    GH_LOGIN_ARGS+=(--insecure-storage)
fi
gh "${GH_LOGIN_ARGS[@]}"
[[ $(gh api "repos/$REPO" --jq .permissions.admin) == true ]] || {
    echo 'Repository administrator access is required.' >&2
    exit 1
}

install -d -m 700 /root/.ssh
if [[ ! -f "$KEY" ]]; then
    ssh-keygen -q -t ed25519 -N '' -C uknowapp-github-cd -f "$KEY"
fi
chmod 600 "$KEY"
ssh-keygen -y -f "$KEY" > "$WORK/key.pub"
awk -v host="$HOST" '{print host " " $1 " " $2}' \
    /etc/ssh/ssh_host_ed25519_key.pub > "$WORK/known_hosts"

if ! id "$ACCOUNT" >/dev/null 2>&1; then
    useradd --system --no-create-home --home-dir "$HOME_CD" \
        --shell /bin/sh --password '*' "$ACCOUNT"
fi
[[ $(getent passwd "$ACCOUNT" | cut -d: -f6) == "$HOME_CD" ]]
[[ $(getent passwd "$ACCOUNT" | cut -d: -f7) == /bin/sh ]]
# Invalid password hash: public-key login only; never give this account a password.
usermod --password '*' "$ACCOUNT"
install -d -m 755 -o root -g root "$HOME_CD" "$HOME_CD/.ssh"

cat > "$WORK/event" <<'EVENT'
#!/usr/bin/env bash
set -Eeuo pipefail
[[ $EUID -eq 0 && $(hostname -s) == ewyjrygeft ]]
cd /root/UknowApp
[[ $(git branch --show-current) == main ]]
# The original service still independently checks exact release CI, backups and health.
systemctl start uknowapp-cd.service
test ! -e /var/lib/uknowapp-cd/blocked
target=$(git ls-remote --exit-code origin refs/heads/main | cut -f1)
[[ -n "$target" && $(git rev-parse HEAD) == "$target" ]]
curl -fsS --max-time 20 --resolve test.uknowschool.ru:443:127.0.0.1 \
    https://test.uknowschool.ru/api/health >/dev/null
# Retire polling only after a real SSH-triggered successful/current deployment.
systemctl disable --now uknowapp-cd.timer
echo "Verified event deployment: $target. Polling disabled."
EVENT

cat > "$WORK/ssh" <<'SSH'
#!/bin/sh
case "$SSH_ORIGINAL_COMMAND" in
    probe) printf '%s\n' UKNOW_CD_SSH_OK ;;
    deploy) exec /usr/bin/sudo -n /usr/local/sbin/uknowapp-cd-event ;;
    *) exit 126 ;;
esac
SSH
bash -n "$WORK/event"
sh -n "$WORK/ssh"
install -o root -g root -m 755 "$WORK/event" /usr/local/sbin/uknowapp-cd-event
install -o root -g root -m 755 "$WORK/ssh" /usr/local/sbin/uknowapp-cd-ssh

printf '%s\n' \
    'uknow-cd-trigger ALL=(root) NOPASSWD: /usr/local/sbin/uknowapp-cd-event ""' \
    > "$WORK/sudoers"
visudo -cf "$WORK/sudoers"
install -o root -g root -m 440 "$WORK/sudoers" /etc/sudoers.d/uknowapp-cd-trigger
printf 'restrict,command="/usr/local/sbin/uknowapp-cd-ssh" %s\n' \
    "$(cat "$WORK/key.pub")" > "$WORK/authorized_keys"
install -o root -g root -m 644 "$WORK/authorized_keys" "$HOME_CD/.ssh/authorized_keys"

echo 'Checking restricted SSH login locally...'
probe=$(ssh -F /dev/null -T -i "$KEY" -o BatchMode=yes \
    -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes \
    -o HostKeyAlias="$HOST" -o UserKnownHostsFile="$WORK/known_hosts" \
    -o ConnectTimeout=10 "$ACCOUNT@127.0.0.1" probe)
[[ "$probe" == UKNOW_CD_SSH_OK ]]
sudo -n -l -U "$ACCOUNT" /usr/local/sbin/uknowapp-cd-event >/dev/null

echo 'Uploading deployment credentials directly to GitHub Secrets...'
gh secret set UKNOW_TEST_CD_SSH_KEY --repo "$REPO" < "$KEY"
gh secret set UKNOW_TEST_CD_KNOWN_HOSTS --repo "$REPO" < "$WORK/known_hosts"
if gh api "repos/$REPO/actions/variables/UKNOW_TEST_CD_ENABLED" --silent 2>/dev/null; then
    gh api --method PATCH "repos/$REPO/actions/variables/UKNOW_TEST_CD_ENABLED" \
        -f name=UKNOW_TEST_CD_ENABLED -f value=true --silent
else
    gh api --method POST "repos/$REPO/actions/variables" \
        -f name=UKNOW_TEST_CD_ENABLED -f value=true --silent
fi

# Bootstrap immediately if the latest push has already passed release CI.
# Otherwise the upcoming successful workflow_run will trigger automatically.
target=$(gh api "repos/$REPO/git/ref/heads/main" --jq .object.sha)
if status=$(gh api "repos/$REPO/actions/workflows/435752237/runs?branch=main&event=push&head_sha=$target&per_page=10" \
    --jq '.workflow_runs | sort_by(.id) | last | .conclusion // ""') && [[ "$status" == success ]]; then
    gh workflow run test-deploy.yml --repo "$REPO" --ref main
    echo 'Initial GitHub deployment requested.'
else
    echo 'Latest release CI is not yet confirmed successful. The next successful push validation will trigger deployment.'
fi

echo 'Setup complete. The old timer is left untouched until the first verified SSH deployment.'
echo "GitHub Actions: https://github.com/$REPO/actions/workflows/test-deploy.yml"
echo 'No production settings were changed.'
