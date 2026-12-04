// Audit 3 HH-07: the roles a member list shows (no Firestore import, so the tablet shell,
// which loads Firestore lazily, can use it). A pending applicant (role `newuser`) is left out.
export const LISTED_MEMBER_ROLES = ['owner', 'admin', 'member', 'child', 'guest'] as const;
