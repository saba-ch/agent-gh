-- agent-gh broker schema, version 2: what the approval page's GitHub sign-in
-- needs to keep between leaving for GitHub and coming back.

-- PKCE code verifier for the sign-in in progress (RFC 7636). Cleared once
-- the approver is signed in.
ALTER TABLE web_sessions ADD COLUMN oauth_verifier TEXT;

-- The user code the approver opened the page with, so the page can show it
-- again after sign-in. Always XXXX-XXXX from the user code alphabet (the
-- broker checks the letters; D1 caps GLOB patterns too short to list them).
ALTER TABLE web_sessions ADD COLUMN pending_user_code TEXT
  CHECK (pending_user_code IS NULL OR (pending_user_code GLOB '????-????'
                                        AND upper(pending_user_code) = pending_user_code));
