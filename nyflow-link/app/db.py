"""Every Link connection to Postgres opens here, so a connection cut in the middle of a save cannot hold a patient's card.

Without these limits Postgres keeps the unfinished save, and its locks, for hours: every retry for that patient waits
behind it and uses up one more connection. The ER page gives up on a save after 8 seconds, so an unfinished save is
undone sooner than that and the retry goes through.
"""
import psycopg

LIMITS = " ".join(f"-c {k}={v}" for k, v in {
    "idle_in_transaction_session_timeout": "5s",  # unfinished save whose sender is gone: undo it, release the card
    "idle_session_timeout": "5s",                 # no save open, sender gone: give the connection back
    "lock_timeout": "7s",                         # for each lock; longer than the 5 s above, so a retry outlives the save it waits for
}.items())


def connect(url: str, **kw):
    """Do nothing slow (HiWin, files) while the connection is open: 5 idle seconds end it."""
    return psycopg.connect(url, options=LIMITS, connect_timeout=5,
                           # Link's side of a cut connection: notice within about 10 s instead of 2 hours
                           keepalives_idle=5, keepalives_interval=2, keepalives_count=3, tcp_user_timeout=10000, **kw)


def lost(e: Exception) -> bool:
    """The connection broke, so nobody knows yet whether the save went through."""
    return isinstance(e, psycopg.OperationalError) and (e.sqlstate or "08")[:2] in ("08", "57")
