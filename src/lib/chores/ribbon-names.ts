/**
 * Names for the leaderboard ribbon (CH3-3): each member by first name, so the phone's
 * narrow ribbon never cuts a name mid-word; a member whose first name another member
 * shares keeps their full name, so the two are never confused. Pure.
 */
export function ribbonNames(members: ReadonlyArray<{ uid: string; name: string }>): Map<string, string> {
  const first = (name: string) => name.trim().split(/\s+/)[0] || name.trim();
  const counts = new Map<string, number>();
  for (const member of members) {
    const key = first(member.name).toLocaleLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Map(members.map((member) => {
    const short = first(member.name);
    return [member.uid, (counts.get(short.toLocaleLowerCase()) ?? 0) > 1 ? member.name.trim() : short];
  }));
}
