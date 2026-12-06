'use client';

import { MemberAvatar } from '@/components/member-avatar';
import type { MemberColor } from '@/lib/member-colors';
import type { ChoreStats, MemberChoreStats } from '@/lib/chores/stats';

// Fair share this week (audit CA-26, CA3-3), from the Chores leaderboard's own stats
// (`computeChoreStats`, the household's week, CA-16), so the two never disagree. Four
// separate measures, never one blended score:
// - assigned completion: of this member's chores due so far, how many are done;
// - household contribution: their share of what the household completed this week;
// - estimated workload: their share of this week's assigned effort (a chore with more
//   steps weighs more, so five big chores never look like less than ten quick ones);
// - points earned (stickers for child accounts), only while the household shows the
//   leaderboard: turning it off hides scores here too.

const percent = (share: number) => `${Math.round(share * 100)}%`;

export function fairShareMeasures(member: MemberChoreStats, showScores: boolean): Array<{ label: string; value: string }> {
  const base = [
    { label: 'Done of theirs', value: member.weekAssigned > 0 ? `${member.weekAssignedDone} of ${member.weekAssigned} due so far` : 'Nothing due yet' },
    { label: 'Share of what got done', value: percent(member.contributionShare) },
    { label: 'Share of the workload', value: percent(member.workloadShare) },
  ];
  if (!showScores) return base;
  return [...base, member.stickerMode
    ? { label: 'Stickers', value: String(member.stickers) }
    : { label: 'Points', value: String(member.weekPoints) }];
}

export function FairShareStrip({ stats, colors, photos, showScores }: { stats: ChoreStats; colors: Map<string, MemberColor>; photos: Map<string, string | null | undefined>; showScores: boolean }) {
  const shown = stats.members.filter(member => member.weekAssigned > 0 || member.weekCompleted > 0 || member.weekEffort > 0);
  if (shown.length === 0) return null;
  return (
    <section aria-labelledby="fair-share-title" className="rounded-xl border bg-card p-3 shadow-raised" data-testid="calendar-fair-share">
      <h2 id="fair-share-title" className="mb-2 text-sm font-semibold text-foreground">Fair share this week</h2>
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {shown.map(member => (
          <li key={member.uid} className="flex min-w-0 items-start gap-2 text-sm text-foreground" data-testid={`fair-share-${member.uid}`}>
            <MemberAvatar uid={member.uid} name={member.name} photoUrl={photos.get(member.uid)} color={colors.get(member.uid)} size="sm" decorative />
            <div className="min-w-0 flex-1">
              <p className="font-medium [overflow-wrap:anywhere]">{member.name}</p>
              <dl className="grid grid-cols-[auto_1fr] gap-x-2 text-xs">
                {fairShareMeasures(member, showScores).map(measure => (
                  <div key={measure.label} className="contents">
                    <dt className="text-muted-foreground">{measure.label}</dt>
                    <dd className="text-foreground">{measure.value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
