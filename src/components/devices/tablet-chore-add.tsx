'use client';

// Add a chore on a wall tablet (CH3-7; docs/modules/devices/README.md, "Tablet shell", Chores;
// docs/modules/chores/README.md). A one-time chore at face level: a name from the household's
// chore library (this room's first) or typed after "Other…", the room (this tablet's, preset),
// the day (Today or Tomorrow) and who it is for (Unassigned by default, the person adding it,
// or someone with an account). There is no reward, steps, notes or repeat here: those need a
// personal account. Add is the `chores.create` device action ("Who's here?" first, a PIN when
// the points-PIN setting asks); the server decides whether naming someone else is allowed
// (chores.assign) and the toast's Undo removes the chore while nobody has touched it.

import { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useBackCloses } from '@/hooks/use-back-closes';
import { useUnsavedInput } from '@/hooks/use-shell-busy';
import { cn } from '@/lib/utils';
import { GENERAL_ROOM_ID, UNKNOWN_ROOM_ID } from '@/lib/dashboard/facts';
import { householdToday } from '@/lib/household-day';
import { addDaysToKey } from '@/lib/chores/dates';
import {
  addChoreChips,
  choreAssigneeOptions,
  newChoreIntent,
  tabletRoomOf,
  TABLET_CHORE_NAME_MAX,
  type NewChoreAssignee,
} from '@/lib/devices/tablet-sections';
import { useTablet } from './tablet-context';

const chip = 'inline-flex min-h-12 items-center rounded-full border px-4 text-base';
const chipOn = 'border-primary bg-primary text-primary-foreground';
const chipOff = 'border-border bg-card';
/** The "Other…" chip (no library name can be empty). */
const OTHER = '';

/** The "Add a chore" button of the Chores view; `roomId` presets a room view's room. */
export function TabletAddChoreButton({ roomId }: { roomId?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="inline-flex min-h-12 items-center gap-2 rounded-lg border border-border px-4 text-base font-medium"
        onClick={() => setOpen(true)}
        data-testid="tablet-chore-add-open"
      >
        <Plus aria-hidden className="h-5 w-5" /> Add a chore
      </button>
      {open && <TabletAddChore roomId={roomId} onClose={() => setOpen(false)} />}
    </>
  );
}

function TabletAddChore({ roomId, onClose }: { roomId?: string; onClose: () => void }) {
  const { data, settings, roster, household, runAction } = useTablet();
  const facts = data.sectionFacts ?? {};
  const rooms = useMemo(
    () => (facts.chores?.rooms ?? []).filter((room) => room.id !== GENERAL_ROOM_ID && room.id !== UNKNOWN_ROOM_ID).map((room) => ({ id: room.id, name: room.name })),
    [facts.chores?.rooms],
  );
  const preset = roomId ?? tabletRoomOf(facts, settings.room)?.id ?? null;
  const [room, setRoom] = useState<string | null>(preset && rooms.some((entry) => entry.id === preset) ? preset : null);
  const chips = useMemo(() => addChoreChips(facts.chores?.library ?? [], room), [facts.chores?.library, room]);
  const [picked, setPicked] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const today = householdToday(household?.timeZone);
  const tomorrow = addDaysToKey(today, 1);
  const [later, setLater] = useState(false);
  const people = useMemo(() => choreAssigneeOptions(roster), [roster]);
  const [assignee, setAssignee] = useState<NewChoreAssignee>({ kind: 'none' });
  const [busy, setBusy] = useState(false);
  useBackCloses(true, onClose);
  useUnsavedInput(typed.trim().length > 0);

  const task = picked === OTHER ? typed : picked ?? '';
  const intent = newChoreIntent({ task, roomId: room, day: later ? tomorrow : today, assignee });
  const isAssignee = (other: NewChoreAssignee) =>
    other.kind === assignee.kind && (other.kind !== 'member' || (assignee.kind === 'member' && assignee.uid === other.uid));

  const add = async () => {
    if (!intent || busy) return;
    setBusy(true);
    try {
      const outcome = await runAction({ capability: 'chores.create', label: `Add ${intent.task}`, intent: { chore: intent } });
      // Close once it is added, waiting offline, or possibly added (its Undo is offered); a refusal,
      // recorded (a room gone, a person who can't be given chores) or not, keeps what was chosen.
      const status = (outcome.data as { result?: { status?: unknown } } | undefined)?.result?.status;
      if (outcome.queued || outcome.uncertain || (outcome.ok && status === 'created')) onClose();
    } finally {
      setBusy(false);
    }
  };

  const option = (key: string, on: boolean, select: () => void, label: string, testId: string) => (
    <button key={key} type="button" aria-pressed={on} className={cn(chip, on ? chipOn : chipOff)} onClick={select} data-testid={testId}>
      {label}
    </button>
  );

  return (
    <Dialog open onOpenChange={(value) => { if (!value) onClose(); }}>
      <DialogContent className="flex max-h-[calc(var(--dialog-max-h)_-_var(--keyboard-inset,0px))] max-w-2xl flex-col gap-4 overflow-hidden" data-testid="tablet-chore-add">
        <DialogHeader>
          <DialogTitle className="font-headline text-2xl">Add a chore</DialogTitle>
          <DialogDescription className="text-base">A one-time chore with no points. An adult can give it points from their phone.</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Chore</legend>
            <div className="flex flex-wrap gap-2" data-testid="tablet-chore-add-chips">
              {chips.map((name) => option(name, picked === name, () => setPicked(name), name, 'tablet-chore-add-chip'))}
              {option('other', picked === OTHER, () => setPicked(OTHER), 'Other…', 'tablet-chore-add-other')}
            </div>
            {picked === OTHER && (
              <Input
                autoFocus
                value={typed}
                maxLength={TABLET_CHORE_NAME_MAX}
                onChange={(event) => setTyped(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void add(); } }}
                placeholder="What needs doing?"
                aria-label="Chore name"
                className="min-h-12 text-lg"
                data-testid="tablet-chore-add-name"
              />
            )}
          </fieldset>
          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Room</legend>
            <div className="flex flex-wrap gap-2" data-testid="tablet-chore-add-rooms">
              {rooms.map((entry) => option(entry.id, room === entry.id, () => setRoom(entry.id), entry.name, `tablet-chore-add-room-${entry.id}`))}
              {option('none', room === null, () => setRoom(null), 'Around the house', 'tablet-chore-add-room-none')}
            </div>
          </fieldset>
          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Due</legend>
            <div className="flex flex-wrap gap-2">
              {option('today', !later, () => setLater(false), 'Today', 'tablet-chore-add-today')}
              {option('tomorrow', later, () => setLater(true), 'Tomorrow', 'tablet-chore-add-tomorrow')}
            </div>
          </fieldset>
          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">For</legend>
            <div className="flex flex-wrap gap-2" data-testid="tablet-chore-add-people">
              {option('none', isAssignee({ kind: 'none' }), () => setAssignee({ kind: 'none' }), 'Unassigned', 'tablet-chore-add-unassigned')}
              {option('actor', isAssignee({ kind: 'actor' }), () => setAssignee({ kind: 'actor' }), 'Me', 'tablet-chore-add-me')}
              {people.map((person) => option(person.uid, isAssignee({ kind: 'member', uid: person.uid }), () => setAssignee({ kind: 'member', uid: person.uid }), person.name, `tablet-chore-add-person-${person.uid}`))}
            </div>
          </fieldset>
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" className="min-h-12 rounded-lg border border-border px-5 text-base" onClick={onClose} data-testid="tablet-chore-add-cancel">Cancel</button>
          <button type="button" className="inline-flex min-h-12 items-center gap-2 rounded-lg bg-primary px-6 text-base font-semibold text-primary-foreground disabled:opacity-60" disabled={!intent || busy} onClick={() => void add()} data-testid="tablet-chore-add-submit">
            <Plus aria-hidden className="h-5 w-5" /> Add
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
