package store

import (
	"testing"

	"github.com/stretchr/testify/require"
)

// A change of the password or mode ends the sessions stored before it. A sign-in checked before the change and stored
// after it is refused, and so is a second change asked for by a session the first one ended.
func TestNothingCheckedBeforeAPasswordChangeIsStoredAfterIt(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	open := Account{Username: "owner", Secret: fixtureKey, AuthMode: AuthOpen}
	_, err := e.db.CreateAccount(e.ctx, open)
	require.NoError(t, err)
	session := func(id string, checked Account) error {
		return e.db.CreateSession(e.ctx, checked, id, 100, 1_000_000, "ua", "127.0.0.1")
	}
	require.NoError(t, session("owner", open))
	require.NoError(t, session("device", open))

	require.NoError(t, e.db.SetPasswordHash(e.ctx, "hash", AuthStandard, "owner", "owner renewed"))
	require.ErrorIs(t, session("late", open), ErrOvertaken)
	require.ErrorIs(t, e.db.SetPasswordHash(e.ctx, "the device's", AuthStandard, "device", "device renewed"), ErrOvertaken)
	require.Equal(t, "owner renewed hash", scalar[string](t, e.db.Reader(), "SELECT (SELECT group_concat(id) FROM sessions) || ' ' || password_hash FROM account"))

	require.NoError(t, e.db.ResetPassword(e.ctx, "reset", fixtureKey)) // `kipple password`, from another process
	require.ErrorIs(t, session("late", Account{PasswordHash: "hash", AuthMode: AuthStandard}), ErrOvertaken)
	require.NoError(t, session("new", Account{PasswordHash: "reset", AuthMode: AuthStandard}))
}
