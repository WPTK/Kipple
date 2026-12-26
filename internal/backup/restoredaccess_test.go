package backup

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

const accessOfBackup = `UPDATE account SET api_password_hash = 'api-hash', secret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
UPDATE feeds SET allow_private_net = 1, allow_insecure_tls = 1`

// confirmed is the staged database of a wizard restore of b, confirmed with a new password hash ("" keeps the backup's).
func confirmed(t *testing.T, b []byte, passwordHash string) string {
	t.Helper()
	r, dir := newRestorer(t)
	_, err := upload(r, b)
	require.NoError(t, err)
	_, ticket, err := r.Uploaded(me)
	require.NoError(t, err)
	require.NoError(t, r.Confirm(context.Background(), ticket, passwordHash))
	return filepath.Join(dir, StagedFile)
}

// A new password chosen in the setup wizard is the only way to sign in after the restore: neither the backup's Reader API
// password nor the secret its Reader tokens are signed with stays beside it.
func TestANewPasswordReplacesEverySignInOfTheBackup(t *testing.T) {
	t.Parallel()
	staged := confirmed(t, rebuilt(t, hostBackup(t), accessOfBackup), "new-hash")
	require.Equal(t, "new-hash", rawQuery(t, staged, "SELECT password_hash FROM account"))
	require.Equal(t, "1", rawQuery(t, staged, "SELECT api_password_hash IS NULL FROM account"))
	require.Equal(t, "1", rawQuery(t, staged, "SELECT length(secret) = 64 AND secret NOT LIKE '0123456789abcdef%' FROM account"))
}

// The network exceptions of a feed (private addresses, an invalid certificate) belong to the network the backup was made
// in. A restore in the setup wizard turns them off, as an OPML import does, and keeps the feed.
func TestARestoredFeedHasNoNetworkExceptions(t *testing.T) {
	t.Parallel()
	b := rebuilt(t, hostBackup(t), accessOfBackup)
	for _, hash := range []string{"", "new-hash"} {
		staged := confirmed(t, b, hash)
		require.Equal(t, "0", rawQuery(t, staged, "SELECT count(*) FROM feeds WHERE allow_private_net = 1 OR allow_insecure_tls = 1"))
		require.Equal(t, "1", rawQuery(t, staged, "SELECT count(*) FROM feeds"))
	}
}

// `kipple restore` names what a file has besides the articles in it. A setting that was set once and reset keeps its row
// with the default value and is not named, and neither is a security setting that Kipple does not read.
func TestGrantsNameWhatIsTurnedOn(t *testing.T) {
	t.Parallel()
	const settings = "its own address and access settings (public address, trusted proxies, Cloudflare Access)"
	backup := hostBackup(t)
	for change, want := range map[string][]string{
		"DELETE FROM settings; INSERT INTO settings (key, value) VALUES ('security.open_lan', 'true')": nil,
		`UPDATE settings SET value = CASE key WHEN 'server.public_url' THEN '""' ELSE '[]' END WHERE key LIKE 'server.%' OR key LIKE 'security.%';
			INSERT INTO settings (key, value) VALUES ('security.cloudflare_access', '{}')`: nil,
		"DELETE FROM settings WHERE key LIKE 'security.%'": {settings},
		"DELETE FROM settings WHERE key LIKE 'server.%'":   {settings},
	} {
		p := filepath.Join(t.TempDir(), "x.db")
		require.NoError(t, os.WriteFile(p, zipEntries(t, rebuilt(t, backup, change))[DBFile], 0o600))
		got, err := Grants(context.Background(), p)
		require.NoError(t, err)
		require.Equal(t, want, got, change)
	}
}
