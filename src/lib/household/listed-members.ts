// Audit 3 HH-07: who appears in member lists. A pending applicant (role `newuser`) is
// visible only to themselves and to holders of household.manageMembers (the owner always),
// never through the member list other features read for names, pickers, the calendar,
// the dashboard, the palette or a wall tablet. Rules do not filter queries, so every
// list of members that is not the membership managers' own view asks for the listed
// roles only (firestore.rules, members list rule).

import { collection, query, where, type CollectionReference, type DocumentData, type Firestore, type Query } from 'firebase/firestore';
import { LISTED_MEMBER_ROLES } from './listed-member-roles';

export { LISTED_MEMBER_ROLES };

/** The household's members without pending applicants. */
export const listedMembersQuery = (db: Firestore, householdId: string): Query<DocumentData> =>
  query(collection(db, 'households', householdId, 'members'), where('role', 'in', [...LISTED_MEMBER_ROLES]));

/** A household collection's query: `members` is limited to listed members, any other collection is whole. */
export const householdCollectionQuery = (ref: CollectionReference<DocumentData>): Query<DocumentData> =>
  ref.id === 'members' ? query(ref, where('role', 'in', [...LISTED_MEMBER_ROLES])) : query(ref);
