'use client';

/**
 * Command palette (H13) with natural-language quick-add and voice add (H14).
 * Ctrl/Cmd+K, "/" or the header search button open it for typing; the dashboard
 * tile "+" buttons, the N/A/F shortcuts and the tab bar's quick-add open it in a
 * mode (Feeding, Item, Chore: `palette-modes.tsx`, QA-15).
 * Typing searches pages, chores, lists, items, pets and maintenance records; a
 * sentence the deterministic parser understands becomes a quick-add suggestion.
 * A sentence it cannot read can be read by AI on request ("Read it with AI", the
 * `parseCommand` action), which returns the same kind of suggestion. Choosing one
 * shows a preview card, and nothing is written until "Confirm": then it adds the
 * shopping items, logs the feeding, creates the one-time or repeating chore (with
 * its assignee and room) or logs the maintenance (with the odometer reading, for
 * the chosen vehicle). Works fully by keyboard (combobox + listbox pattern). There
 * is no cmdk dependency in this project, so the list is a small hand-built listbox.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import {
  ArrowLeft,
  Bell,
  Megaphone,
  MessageCircleQuestion,
  Bot,
  CalendarDays,
  CheckSquare,
  Home,
  Loader2,
  Mic,
  PawPrint,
  Plus,
  ScanBarcode,
  Search,
  ShoppingCart,
  Sparkles,
  User,
  Settings,
  Users,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { ToastAction } from '@/components/ui/toast';
import { Stagger } from '@/components/motion/stagger';
import { parseCommand } from '@/ai/flows/parse-command-flow';
import { getAiActionContext, unwrapAiActionResult } from '@/ai/client';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { playFeedback } from '@/lib/feedback';
import { cn } from '@/lib/utils';
import type { HouseholdPermission } from '@/lib/types';
import { assignableMembers, defaultList, describeRepeat, parseQuickAdd, parseQuickAddClauses, createSettlementGuard, planUnconfirmedSettlement, quickAddRetryMessage, resolveChoreAssignee, unconfirmedShoppingMessage, type MaintenanceTarget, type QuickAddAsset, type QuickAddContext, type QuickAddIntent, type QuickAddMember, type QuickAddRoom, type QuickAddVehicle } from '@/lib/dashboard/quick-add';
import { buildAiParseRequest, createRevisionGuard, intentFromAiParse, shouldOfferAiParse } from '@/lib/dashboard/quick-add-ai';
import { mileageNote, type QuickMaintenanceRequest } from '@/lib/dashboard/quick-add-writes';
import { NO_ANSWER_MESSAGE } from '@/components/maintenance/maintenance-action-client';
import { undoOfferMs } from '@/lib/maintenance/action-call';
import { batchBlocker, canSplitChip, joinChips, removeChip, splitChip } from '@/lib/dashboard/quick-add-preview';
import { defaultMaintenanceTarget, describeIntent, failedSectionsFor, feedingPortion, maintenanceTargetName as targetName, quickAddConfirmBlocker, type IndexSection } from '@/lib/dashboard/quick-add-preview';
import { choreCapabilities } from '@/lib/chores/list';
import { friendlyError } from '@/lib/friendly-error';
import { notifyDataChanged, type DataChangedModule } from '@/lib/data-changed';
import { FEED_UNDO_MS, feedAgainPrompt, petFeedToastGroup } from '@/lib/pets/feed-decision';
import { feedConfirmOf, newFeedOpId, type FeedConfirm } from '@/lib/pets/feed-plan';
import { undoFeedPress } from '@/lib/pets/feed-operation';
import { checkEarlierTime, EARLIER_REFUSALS, earlierChoice } from '@/lib/pets/feed-earlier';
import { waitingWriteCopy } from '@/lib/pets/personal-writes';
import { GO_TARGETS, isComposingKey } from '@/lib/dashboard/shortcuts';
import { householdToday, householdWallClock } from '@/lib/household-zone';
import { useCommandIndex } from './use-command-index';
import { isBrowserOffline } from '@/lib/firestore-offline';
import type { HouseholdAlias, ProductCandidate } from '@/lib/products/matching';
import { choicesToAsk, firstSuggestion, forList, mergePreview, requestedLine, typingLine } from '@/lib/products/suggestion';
import { ProductChoice } from '@/components/shopping/product-choice';
import { exactResultHidesGuess, groupContiguous, resultsAnnouncement, recentItemsKey, recentPicksKey, recentUse, searchScore } from '@/lib/dashboard/command-search';
import { highlightRowWhenShown } from './search-hit';
import { addShoppingItems, createOneTimeChore, createRepeatingChore, feedingPreviewLine, logFeeding, logMaintenance, undoOneTimeChore, undoQuickMaintenance, undoShoppingAdd } from './quick-add-actions';
import { QUICK_ADD_UNDO_MS, batchUndoOffer, batchUndoToast, maintenanceUndoToast, shoppingSavedCopy, undoKeptToast, type BatchUndoEntry, type BatchUndoResult, type ItemUndo } from '@/lib/dashboard/quick-add-undo';
import { useVoiceInput } from './use-voice-input';
import dynamic from 'next/dynamic';
import { lookupBarcode } from '@/ai/flows/lookup-barcode-flow';
import { scanLookupErrorMessage, scanLookupOutcome } from '@/lib/dashboard/quick-add-scan';
import { VOICE_DISCLOSURE, voiceAutoPreview } from '@/lib/dashboard/voice';
import { ChoreMode, FeedingMode, ItemMode, MessageMode } from './palette-modes';
import { bareVerbOffer, feedingModeState, itemModeState, modeBlocker, MODE_COPY, MODE_PERMISSION, type PaletteMode } from '@/lib/dashboard/palette-mode';
import { choreAnswer, choreWork, CHORES_UNREADABLE, pantryExpiringAnswer, readCommand, shoppingAnswer } from '@/lib/dashboard/command-reading';
import { courseKey, describeEveryday, parseEveryday, type EverydayIntent } from '@/lib/dashboard/everyday';
import type { ScheduleCompletionTarget } from '@/lib/maintenance/schedules';
import { groupPantryBatches } from '@/lib/shopping/pantry-batches';
import { loggerName } from '@/lib/pets/care';
import { EverydayPreview } from './everyday-preview';
import { actionFocus, resultActions, type DueCourse, type ResultAction } from '@/lib/dashboard/result-actions';
import { doseChoices, occurrenceLabel } from '@/lib/pets/medication-course';
import { MAINTENANCE_LOGS_HREF, PANTRY_HREF, shoppingListHref } from '@/lib/dashboard/links';

// The camera scanner loads only when the Scan button is pressed (QA-24).
const PaletteScanner = dynamic(() => import('@/components/barcode-scanner').then((mod) => mod.BarcodeScanner), { ssr: false });

type Page = { href: string; label: string; icon: LucideIcon; permission?: HouseholdPermission; keywords?: string };

const PAGES: Page[] = [
  { href: '/', label: 'Home', icon: Home, keywords: 'dashboard' },
  { href: '/chores', label: 'Chores', icon: CheckSquare, permission: 'chores.view', keywords: 'tasks chart' },
  { href: '/calendar', label: 'Calendar', icon: CalendarDays, permission: 'chores.view', keywords: 'schedule week month' },
  { href: '/shopping', label: 'Shopping', icon: ShoppingCart, permission: 'shopping.view', keywords: 'lists pantry groceries' },
  { href: '/pets', label: 'Pets', icon: PawPrint, permission: 'pets.view', keywords: 'feeding' },
  { href: '/maintenance', label: 'Maintenance', icon: Wrench, permission: 'maintenance.view', keywords: 'assets vehicles' },
  { href: '/automation', label: 'Automation', icon: Bot, permission: 'automation.view', keywords: 'home assistant' },
  { href: '/notifications', label: 'Notifications', icon: Bell, permission: 'notifications.view' },
  { href: '/household', label: 'Household', icon: Users, permission: 'household.view', keywords: 'members invite roles' },
  { href: '/library', label: 'Barcode Library', icon: ScanBarcode, keywords: 'products' },
  { href: '/profile', label: 'Profile', icon: User, keywords: 'settings appearance theme' },
  // Settings by what people call them (QA-10): "dark mode" finds Appearance.
  { href: '/profile', label: 'Appearance', icon: Settings, keywords: 'dark mode light theme text size font motion colour color settings' },
  { href: '/profile', label: 'Chore reminders', icon: Settings, keywords: 'reminder time notifications settings' },
  { href: '/profile', label: 'Push notifications', icon: Settings, keywords: 'push phone alerts settings' },
  { href: '/household?tab=members', label: 'Members', icon: Users, permission: 'household.view', keywords: 'people family kids household' },
  { href: '/household?tab=invites', label: 'Invite codes', icon: Users, permission: 'household.view', keywords: 'invite join code' },
  { href: '/household?tab=devices', label: 'Tablets', icon: Users, permission: 'household.view', keywords: 'devices wall tablet pair' },
  { href: '/maintenance?tab=reminders', label: 'Maintenance reminders', icon: Wrench, permission: 'maintenance.view', keywords: 'due service schedule' },
  { href: '/shopping?tab=pantry', label: 'Pantry', icon: ShoppingCart, permission: 'shopping.view', keywords: 'inventory cupboard expiring' },
];

const goHint = (href: string) => {
  const letter = Object.entries(GO_TARGETS).find(([, target]) => target.href === href)?.[0];
  return letter ? `G ${letter.toUpperCase()}` : undefined;
};

type Option = {
  id: string;
  group: string;
  label: string;
  detail?: string;
  hint?: string;
  icon: LucideIcon;
  run: () => void;
};

const INTENT_PERMISSION: Record<QuickAddIntent['kind'], HouseholdPermission> = {
  shopping: 'shopping.edit',
  feeding: 'pets.addLogs',
  chore: 'chores.create',
  // The same permission Maintenance requires to add a log.
  maintenance: 'maintenance.createLogs',
};

/** What the member picked in the preview card. */
export type PreviewChoices = {
  assignee: QuickAddMember | null;
  room: QuickAddRoom | null;
  target: MaintenanceTarget | null;
};

const NO_CHOICES: PreviewChoices = { assignee: null, room: null, target: null };

/** At most this many pets are looked up for one feeding question (QA3-1). */
const FEEDING_ANSWERS = 4;

export function CommandPalette({
  open,
  onOpenChange,
  initialMode,
  startVoice,
  sheet = false,
  returnFocus = null,
}: {
  /** What had focus when the palette was asked for; it gets focus back on close (QA-5). */
  returnFocus?: HTMLElement | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Open in Feeding, Item or Chore mode (QA-15); null opens the typing palette. */
  initialMode: PaletteMode | null;
  startVoice: boolean;
  /**
   * Opened by the phone tab bar's "+" (SL3-1): on phones the palette is a bottom sheet
   * whose empty state is a set of large labelled actions above the search field.
   */
  sheet?: boolean;
}) {
  const router = useRouter();
  const { currentUser, currentMember, permissions, household } = useAuth();
  const { toast, toastError } = useToast();
  const index = useCommandIndex(open);
  const voice = useVoiceInput();
  // The command center remounts the palette (new `key`) each time it opens, so the
  // initial mode comes straight from props.
  const [mode, setMode] = useState<PaletteMode | null>(initialMode);
  // What is typed in Item or Chore mode (kept when a preview goes Back).
  const [modeText, setModeText] = useState('');
  // The list picked in Item mode: kept here, because the Item panel unmounts while
  // the preview shows, so Back after a failed save returns to the same list.
  const [itemListId, setItemListId] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [activeChoice, setActive] = useState(0);
  const [pending, setPending] = useState<QuickAddIntent | null>(null);
  // An everyday sentence's preview (QA3-4): a care entry, a dose, a service, a pantry use or a message.
  const [everydayPending, setEverydayPending] = useState<EverydayIntent<ScheduleCompletionTarget> | null>(null);
  // Scan into quick add (QA-24): the camera is on while `scan.open`.
  const [scan, setScan] = useState<{ open: boolean; status: 'idle' | 'looking' | 'miss' | 'error'; message?: string }>({ open: false, status: 'idle' });
  // Several things from one sentence (QA-25), shown stacked with one Confirm.
  const [batch, setBatch] = useState<{ intents: QuickAddIntent[]; notes: string[]; restricted?: boolean } | null>(null);
  // "Still sending…" for stacked shopping entries not confirmed yet (Confirm stays off).
  const [batchStatus, setBatchStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [retryMessage, setRetryMessage] = useState<string | null>(null);
  // Shopping entries saved but not confirmed yet ("Still sending…"): the preview
  // keeps them (retry state) and Confirm waits until they settle.
  const [unconfirmedMessage, setUnconfirmedMessage] = useState<string | null>(null);
  // Each wait for them belongs to this instance's current preview: Back, closing
  // and unmounting invalidate it (the command center remounts on every open).
  const [shoppingSettles] = useState(createSettlementGuard);
  useEffect(() => {
    if (!open) shoppingSettles.invalidate();
  }, [open, shoppingSettles]);
  useEffect(() => () => shoppingSettles.invalidate(), [shoppingSettles]);
  // "Sam fed Rex 12 min ago. Feed again?" for the feeding being previewed (tied to
  // that preview, so a new or edited one never inherits the answer).
  // The answer is bound to the state the question was asked for (PE-23g).
  const [feedAgain, setFeedAgain] = useState<{ intent: QuickAddIntent; prompt: string; confirm: FeedConfirm } | null>(null);
  const feedAgainPromptText = feedAgain && feedAgain.intent === pending ? feedAgain.prompt : null;
  // One operation id per previewed feeding: pressing Confirm again (a retry, or
  // "Feed again") reuses it, so the feeding is recorded once (PE-23h).
  const feedOp = useRef<{ intent: QuickAddIntent; opId: string } | null>(null);
  // A maintenance log whose server call got no answer: Confirm on the same preview resends this
  // exact request (same op id), so it is saved once (MA-20).
  const maintenanceOp = useRef<{ intent: QuickAddIntent; request: QuickMaintenanceRequest } | null>(null);
  // "Last fed 10 min ago by Sam (wet)" in the feeding preview before saving (PE-23e).
  const [lastFed, setLastFed] = useState<{ intent: QuickAddIntent; line: string } | null>(null);
  const lastFedText = lastFed && lastFed.intent === pending ? lastFed.line : null;
  const previewHouseholdId = currentUser?.householdId ?? null;
  // Device-local use history (QA-11, QA-18): picked results and added items.
  const picks = useMemo(() => recentUse(typeof window === 'undefined' ? null : window.localStorage, recentPicksKey(previewHouseholdId ?? '')), [previewHouseholdId]);
  const recentItems = useMemo(() => recentUse(typeof window === 'undefined' ? null : window.localStorage, recentItemsKey(previewHouseholdId ?? '')), [previewHouseholdId]);
  const previewTimeZone = household?.timeZone ?? null;
  useEffect(() => {
    if (!pending || pending.kind !== 'feeding' || !previewHouseholdId) return;
    let active = true;
    const intent = pending;
    feedingPreviewLine(previewHouseholdId, intent.pet.id, previewTimeZone, intent.pet.profile)
      .then((line) => { if (active) setLastFed({ intent, line }); })
      .catch(() => { if (active) setLastFed({ intent, line: 'Last feeding unavailable' }); });
    return () => { active = false; };
  }, [pending, previewHouseholdId, previewTimeZone]);
  const inputRef = useRef<HTMLInputElement>(null);
  // A touch screen: no keyboard is raised unless the member taps the field (QA-14).
  const [coarse] = useState(() => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches);
  // A final spoken sentence opens its preview once the index has loaded (QA-22).
  const [voiceFinal, setVoiceFinal] = useState(false);
  const listId = useId();
  const optionId = (i: number) => `${listId}-option-${i}`;

  const self = useMemo<QuickAddMember | null>(() => {
    if (!currentUser) return null;
    return index.members.find((member) => member.uid === currentUser.uid || member.email === currentUser.email)
      ?? { uid: currentUser.uid, email: currentUser.email, name: currentUser.displayName || currentUser.email };
  }, [currentUser, index.members]);

  const canAssign = choreCapabilities(permissions).canAssign;
  const assignable = useMemo(() => {
    if (!currentUser) return [];
    const list = assignableMembers(index.members, currentUser, canAssign);
    return list.length > 0 || !self ? list : [self];
  }, [index.members, currentUser, canAssign, self]);

  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const navigate = useCallback((href: string) => {
    close();
    router.push(href);
  }, [close, router]);

  const quickContext = useMemo<QuickAddContext | null>(() => (currentUser ? {
    now: householdWallClock(household?.timeZone),
    viewer: { uid: currentUser.uid, email: currentUser.email },
    members: index.members,
    pets: index.pets,
    lists: index.lists,
    shoppingDestinationId: index.shoppingDestinationId,
    rooms: index.rooms,
    vehicles: index.vehicles,
    assets: index.assets,
  } : null), [currentUser, household?.timeZone, index.members, index.pets, index.lists, index.shoppingDestinationId, index.rooms, index.vehicles, index.assets]);

  /** Only intents the member may save (the same permissions as the module screens). */
  const permitted = useCallback((candidate: QuickAddIntent | null): QuickAddIntent | null => {
    if (!candidate || !permissions[INTENT_PERMISSION[candidate.kind]]) return null;
    if (candidate.kind === 'shopping' && !candidate.list) return null;
    return candidate;
  }, [permissions]);

  // What the sentence is for (QA3-1), before any action is offered: a question is
  // answered, a negation prepares nothing, a polite request is read without its
  // request words. Only an action reaches the quick-add parser and the AI reader.
  const reading = useMemo(
    () => readCommand(text, { members: index.members, pets: index.pets, lists: index.lists }),
    [text, index.members, index.pets, index.lists],
  );
  const actionText = reading.kind === 'action' ? reading.text : null;

  // A feeding question ("did anyone feed the dogs?") shows each pet's last feeding. Each
  // pet is read once per palette, after typing pauses, never on every keystroke.
  const [fedLines, setFedLines] = useState<Record<string, string>>({});
  const fedRequested = useRef(new Set<string>());
  const askedPets = useMemo(() => (reading.kind === 'question' && reading.topic === 'feeding' ? reading.pets.slice(0, FEEDING_ANSWERS) : []), [reading]);
  const feedHouseholdId = currentUser?.householdId ?? null;
  const feedTimeZone = household?.timeZone ?? null;
  useEffect(() => {
    if (askedPets.length === 0 || !feedHouseholdId) return;
    const timer = window.setTimeout(() => {
      for (const pet of askedPets) {
        if (fedRequested.current.has(pet.id)) continue;
        fedRequested.current.add(pet.id);
        feedingPreviewLine(feedHouseholdId, pet.id, feedTimeZone, pet.profile)
          .then((line) => setFedLines((current) => ({ ...current, [pet.id]: line })))
          .catch(() => setFedLines((current) => ({ ...current, [pet.id]: 'Last feeding unavailable' })));
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [askedPets, feedHouseholdId, feedTimeZone]);

  // Everyday sentences first (QA3-4): "walked Maple", "gave Pixel his flea dose", "replaced the
  // air filter", "used the last yogurt", "dinner is ready". Each needs the record it names to be
  // read, and is offered only to members who may tap that record's button.
  const messageBlocker = currentMember && (currentMember.status ?? 'active') === 'active' ? modeBlocker('message', permissions, currentMember.role) : MODE_COPY.message.denied;
  const everyday = useMemo(() => {
    if (index.loading || !actionText) return null;
    const read = parseEveryday<ScheduleCompletionTarget>(actionText, {
      pets: permissions['pets.addLogs'] ? index.pets : [],
      courses: permissions['pets.addLogs'] ? index.courses : null,
      schedules: permissions['maintenance.edit'] && permissions['maintenance.createLogs'] ? index.schedules : [],
      pantry: permissions['shopping.edit'] && index.pantry ? groupPantryBatches(index.pantry) : null,
    });
    if (read?.kind === 'message' && messageBlocker) return null;
    return read;
  }, [actionText, index.loading, index.pets, index.courses, index.schedules, index.pantry, permissions, messageBlocker]);
  // Keyed by pet and course: two pets' courses can share a document id (a confirmed legacy medication).
  const courseViews = useMemo(() => new Map((index.courses ?? []).map((course) => [courseKey(course.petId, course.id), course.view])), [index.courses]);
  // Search results you can act on (QA3-5): what each action needs, from the index already read.
  const resultContext = useMemo(() => {
    const now = new Date();
    const zone = household?.timeZone;
    const courses: DueCourse[] | null = index.courses ? index.courses.map((course) => {
      const prefill = doseChoices(course.view, now, zone).prefill;
      return { id: course.id, petId: course.petId, name: course.name, dosage: course.dosage, due: prefill && !prefill.covered ? occurrenceLabel(prefill, now, zone) : null };
    }) : null;
    return {
      pets: index.pets,
      canLogPets: Boolean(permissions['pets.addLogs']),
      courses: permissions['pets.addLogs'] ? courses : null,
      schedules: permissions['maintenance.edit'] && permissions['maintenance.createLogs'] ? index.schedules : [],
      pantry: index.pantry ? groupPantryBatches(index.pantry) : null,
      canUsePantry: Boolean(permissions['shopping.edit']),
      entries: index.entries,
      today: householdToday(zone),
      timeZone: zone,
    };
  }, [index.courses, index.pets, index.schedules, index.pantry, index.entries, permissions, household?.timeZone]);

  // No suggestion until the index (members, rooms, lists, pets, vehicles, assets)
  // has loaded: a sentence read against half the records could pick the wrong (or
  // no) assignee, room, list or vehicle. Each new sentence is read against the
  // current time, so "tomorrow" stays right if the palette is open past midnight.
  const intent = useMemo(
    () => (quickContext && !index.loading && actionText && !everyday ? permitted(parseQuickAdd(actionText, { ...quickContext, now: householdWallClock(household?.timeZone) })) : null),
    [actionText, quickContext, permitted, index.loading, household?.timeZone, everyday],
  );

  // "milk and eggs, and remind Sam …" or "fed Maple and Oreo": every clause permitted (QA-25).
  const clauses = useMemo(() => {
    if (!quickContext || index.loading || !actionText || everyday) return null;
    const read = parseQuickAddClauses(actionText, { ...quickContext, now: householdWallClock(household?.timeZone) });
    if (!read) return null;
    const allowed = read.map((entry) => permitted(entry));
    return allowed.every((entry): entry is QuickAddIntent => entry !== null) ? allowed : null;
  }, [actionText, quickContext, index.loading, permitted, household?.timeZone, everyday]);

  // AI reading (H13 fallback): only on request, for a sentence the parser could not read.
  const [aiState, setAiState] = useState<{ status: 'idle' | 'reading' | 'none' | 'error'; message?: string }>({ status: 'idle' });
  const [pendingFromAi, setPendingFromAi] = useState(false);
  const canQuickAdd = Object.values(INTENT_PERMISSION).some((permission) => permissions[permission]);
  // A bare command verb ("fed", "add ") is never an entry (QA-1): it offers the
  // pets to feed, or the Item or Chore mode, and is never sent to the AI reader.
  const bareOffer = useMemo(
    () => (index.loading ? null : bareVerbOffer(text, index.pets, (candidate) => Boolean(permissions[MODE_PERMISSION[candidate]]))),
    [text, index.loading, index.pets, permissions],
  );
  // The AI reader only ever prepares an action, so a question or a negation never offers it.
  const offerAi = canQuickAdd && !index.loading && !bareOffer && actionText !== null && !everyday && shouldOfferAiParse(actionText, intent);

  // Mic, speak, Confirm (QA-22): an explicit spoken intent goes straight to its
  // preview; nothing is saved before Confirm.
  // (Adjusted while rendering, React's pattern for state that follows other state.)
  if (voiceFinal && !index.loading) {
    setVoiceFinal(false);
    if (!pending && !everydayPending && everyday) {
      setEverydayPending(everyday);
    } else if (!pending && voiceAutoPreview(intent)) {
      setPendingFromAi(false);
      setPending(intent);
    }
  }

  // Each AI read belongs to one input revision. Editing the text, opening another
  // preview or going back starts a new revision, so a slower, older answer (or
  // its error) never replaces what the member is looking at now.
  const [aiRequests] = useState(createRevisionGuard);
  // Barcode lookups (QA-24) are tied to the same moments: a stale one never opens its preview.
  const [scanRequests] = useState(createRevisionGuard);
  const invalidateAi = useCallback(() => {
    aiRequests.invalidate();
    setAiState({ status: 'idle' });
    scanRequests.invalidate();
    setScan((current) => (current.status === 'looking' ? { open: current.open, status: 'idle' } : current));
  }, [aiRequests, scanRequests]);

  const readWithAi = useCallback(async () => {
    const householdId = currentUser?.householdId;
    if (!householdId || !quickContext) return;
    // A second press (double click, Enter twice) while this sentence is being read
    // would discard the first, already charged answer; wait for it instead.
    if (aiRequests.isPending()) return;
    const revision = aiRequests.next();
    const context = { ...quickContext, now: householdWallClock(household?.timeZone) };
    setAiState({ status: 'reading' });
    try {
      const sentence = actionText ?? text;
      const { input, refs } = buildAiParseRequest(sentence, context);
      const output = unwrapAiActionResult(await parseCommand(input, await getAiActionContext(householdId)));
      if (!aiRequests.isCurrent(revision)) return;
      const raw = intentFromAiParse(output, refs, context, sentence);
      const read = permitted(raw);
      if (!read) {
        // Honest copy (QA-5): a shopping answer with no list to add to, or a kind the
        // member may not add, is said as such, never "could not read".
        if (raw?.kind === 'shopping' && !raw.list) setAiState({ status: 'error', message: 'There is no shopping list to add to yet. Create one in Shopping first.' });
        else if (raw && !permissions[INTENT_PERMISSION[raw.kind]]) setAiState({ status: 'error', message: 'AI read that as something your role cannot add.' });
        else setAiState({ status: 'none' });
        return;
      }
      aiRequests.invalidate();
      setAiState({ status: 'idle' });
      setPendingFromAi(true);
      setPending(read);
    } catch (error) {
      if (!aiRequests.isCurrent(revision)) return;
      setAiState({ status: 'error', message: error instanceof Error && error.message ? error.message : friendlyError(error) });
    } finally {
      aiRequests.settle(revision);
    }
  }, [currentUser?.householdId, quickContext, text, actionText, permitted, aiRequests, household?.timeZone, permissions]);

  const options = useMemo<Option[]>(() => {
    const typed = text.trim();
    // A question or a negation searches its content words only ("whats due for the
    // kitchen" searches "kitchen"); everything else searches what was typed.
    const search = reading.kind === 'question' || reading.kind === 'negation' ? reading.search : typed;
    // The phone's quick-add sheet shows its big actions instead of the mode rows and pages (SL3-1).
    const sheetShown = sheet && !typed;
    const pages = PAGES.filter((page) => !page.permission || permissions[page.permission]);
    const pageOptions: Option[] = sheetShown || (typed && !search) ? [] : pages
      // Settings entries show only when searched for; the empty list keeps the main pages.
      .filter((page) => search || !page.href.includes('?') && !['Appearance', 'Chore reminders', 'Push notifications'].includes(page.label))
      .map((page) => ({ page, score: search ? searchScore({ label: page.label, keywords: page.keywords }, search) : 1 }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, search ? 4 : PAGES.length)
      .map(({ page }) => ({
        id: `page-${page.label}-${page.href}`,
        group: 'Go to',
        label: page.label,
        hint: goHint(page.href),
        icon: page.icon,
        run: () => navigate(page.href),
      }));

    const groupIcons: Record<string, LucideIcon> = { Chores: CheckSquare, Rooms: Home, Shopping: ShoppingCart, Pantry: ShoppingCart, Pets: PawPrint, Maintenance: Wrench };
    // Every typed word against label, detail and keywords, one typo allowed, then
    // what is used often and lately (QA-11).
    const found = search
      ? index.entries
          .map((entry) => ({ entry, score: searchScore(entry, search) }))
          .filter((item) => item.score > 0)
          .map((item) => ({ ...item, score: item.score + picks.boost(item.entry.id) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, 8)
          .map(({ entry }) => entry)
      : [];
    const records: Option[] = found.map((entry) => ({
      id: entry.id,
      group: entry.group,
      label: entry.label,
      detail: entry.detail,
      icon: groupIcons[entry.group],
      run: () => {
        picks.record([entry.id]);
        navigate(entry.href);
        if (entry.hitId) highlightRowWhenShown(entry.hitId);
      },
    }));

    // A question gets its answer first, from what the palette has already read (QA3-1).
    const answers: Option[] = [];
    if (reading.kind === 'question' && !index.loading) {
      const answer = (id: string, title: string, detail: string | undefined, href: string, icon: LucideIcon = MessageCircleQuestion) =>
        answers.push({ id: `answer-${id}`, group: 'Answer', label: title, detail, icon, run: () => navigate(href) });
      if (reading.topic === 'chores' && currentUser && permissions['chores.view']) {
        const reply = index.choreSource
          ? choreAnswer(choreWork(index.choreSource, { uid: currentUser.uid, email: currentUser.email }, new Date(), household?.timeZone, reading.day), reading)
          : CHORES_UNREADABLE;
        answer('chores', reply.title, reply.detail, '/chores', CheckSquare);
      } else if (reading.topic === 'feeding') {
        for (const pet of reading.pets.slice(0, FEEDING_ANSWERS)) {
          answer(`fed-${pet.id}`, `${pet.name}: ${fedLines[pet.id] ?? 'Checking the last feeding…'}`, undefined, `/pets/${encodeURIComponent(pet.id)}`, PawPrint);
        }
      } else if (reading.topic === 'pantry' && permissions['shopping.view']) {
        // "What's expiring this week?" (QA3-4): from the pantry batches already read.
        const reply = pantryExpiringAnswer(index.pantry, householdToday(household?.timeZone), reading.withinDays ?? 3, household?.timeZone);
        answer('pantry-expiring', reply.title, reply.detail, PANTRY_HREF, ShoppingCart);
      } else if (reading.topic === 'shopping') {
        const lists = reading.list ? [reading.list] : index.lists.slice(0, 3);
        for (const list of lists) {
          const items = index.entries.filter((entry) => entry.group === 'Shopping' && entry.hitId && entry.href === shoppingListHref(list.id)).map((entry) => entry.label);
          const reply = shoppingAnswer(list.name, items, index.unreadItemLists.includes(list.id));
          answer(`list-${list.id}`, reply.title, reply.detail, shoppingListHref(list.id), ShoppingCart);
        }
      }
    }

    const quick: Option[] = [];
    if (everyday) {
      const description = describeEveryday(everyday);
      quick.push({
        id: `quick-add-everyday-${everyday.kind}`,
        group: 'Quick add',
        label: description.title,
        detail: description.detail,
        hint: 'Enter',
        icon: everyday.kind === 'service' ? Wrench : everyday.kind === 'pantry' ? ShoppingCart : everyday.kind === 'message' ? MessageCircleQuestion : PawPrint,
        run: () => {
          invalidateAi();
          setEverydayPending(everyday);
        },
      });
    }
    if (bareOffer?.kind === 'feed') {
      for (const feeding of bareOffer.intents) {
        const description = describeIntent(feeding, self);
        quick.push({
          id: `quick-add-feed-${feeding.pet.id}`,
          group: 'Quick add',
          label: description.title,
          detail: description.detail,
          hint: 'Enter',
          icon: PawPrint,
          run: () => {
            invalidateAi();
            setPendingFromAi(false);
            setPending(feeding);
          },
        });
      }
    } else if (bareOffer?.kind === 'mode') {
      const target = bareOffer.mode;
      quick.push({
        id: `quick-add-mode-${target}`,
        group: 'Quick add',
        label: target === 'item' ? 'Add a shopping item…' : 'Add a chore…',
        hint: 'Enter',
        icon: target === 'item' ? ShoppingCart : CheckSquare,
        run: () => {
          invalidateAi();
          setModeText('');
          setMode(target);
        },
      });
    }
    if (clauses) {
      quick.push({
        id: 'quick-add-batch',
        group: 'Quick add',
        label: `Add ${clauses.length} things`,
        detail: clauses.map((entry) => describeIntent(entry, self).title).join(' · '),
        hint: 'Enter',
        icon: Plus,
        run: () => {
          invalidateAi();
          // The stack shows the assignee each chore will really get (without
          // chores.assign, yourself), exactly as it will be saved.
          let restricted = false;
          const intents = clauses.map((entry) => {
            if (entry.kind !== 'chore' || (entry.assigneeQuery && !entry.assignee)) return entry;
            const resolved = resolveChoreAssignee(entry.assignee, assignable, self);
            restricted ||= resolved.restricted;
            return { ...entry, assignee: resolved.assignee };
          });
          setBatch({ intents, notes: [], restricted });
        },
      });
    }
    // A bare-words grocery guess ("dishwasher", "yogurt") is search first (QA3-2): when
    // anything already in the household matches, those records lead and the add is the
    // last choice; a pantry match offers its own name ("Add Greek yogurt"). An explicit
    // add ("add dishwasher tablets to groceries") keeps the add first. A guess still
    // gives way entirely to an exact result (QA-2, QA-11).
    const previewOf = (entry: QuickAddIntent) => () => {
      invalidateAi();
      setPendingFromAi(false);
      setPending(entry);
    };
    const trailing: Option[] = [];
    // An item already needed on the list is pointed at next to the add (SH3-4): "Whole milk
    // is already on the list · +1", matched deterministically from the index (no AI). It
    // opens the preview; for a match that merges on its own the target is set, otherwise
    // the preview asks (Increase quantity / Add as a new item), so Enter, Enter never raises
    // a merely similar item. It keeps QA3-2's order: an explicit add stays first with the
    // match right after it; for a bare-words guess the records lead and the match comes
    // just before the add, which stays last. It is never offered when an exact record
    // result hides the guess (QA-2).
    let match: Option | null = null;
    if (intent?.kind === 'shopping' && intent.list && permissions['shopping.edit']) {
      const first = firstSuggestion(intent.items, forList(index.products, intent.list.id), { aliases: index.aliases });
      if (first) {
        const targetId = first.suggestion.match.candidate.id;
        const raised: QuickAddIntent = first.suggestion.match.auto
          ? { ...intent, items: intent.items.map((item, at) => (at === first.index ? { ...item, mergeTargetId: targetId } : item)) }
          : intent;
        match = {
          id: 'quick-add-match',
          group: 'Already on the list',
          label: typingLine(first.suggestion.match, first.entry.quantity),
          detail: requestedLine(first.suggestion.match.candidate),
          icon: Plus,
          run: previewOf(raised),
        };
      }
    }
    if (intent && !(intent.kind === 'shopping' && !intent.explicit && exactResultHidesGuess(search, [...records, ...pageOptions]))) {
      const guess = intent.kind === 'shopping' && !intent.explicit && records.length > 0;
      // A guess: the match goes before the trailing adds (the add stays last).
      if (match && guess) trailing.push(match);
      const pantry = guess && intent.kind === 'shopping' && intent.items.length === 1
        ? found.filter((entry) => entry.group === 'Pantry').slice(0, 2)
        : [];
      if (pantry.length > 0 && intent.kind === 'shopping') {
        for (const entry of pantry) {
          const named: QuickAddIntent = { ...intent, items: [{ name: entry.label, quantity: intent.items[0].quantity }] };
          const description = describeIntent(named, self);
          trailing.push({ id: `quick-add-pantry-${entry.id}`, group: 'Add to list', label: description.title, detail: description.detail, icon: Plus, run: previewOf(named) });
        }
      } else {
        const description = describeIntent(intent, self);
        (guess ? trailing : quick).push({
          id: 'quick-add',
          group: guess ? 'Add to list' : 'Quick add',
          label: description.title,
          detail: description.detail,
          hint: guess ? undefined : 'Enter',
          icon: Plus,
          run: previewOf(intent),
        });
      }
      // An explicit add (or a guess with nothing found): the add stays first, the match right after it.
      if (match && !guess) quick.push(match);
    }
    // An empty palette offers what is added often ("Add again", QA-18) and the
    // tile actions; a tap goes straight to the preview or the mode.
    if (!typed && quickContext && !index.loading) {
      const list = defaultList(quickContext.lists, quickContext.shoppingDestinationId);
      if (list && permissions['shopping.edit']) {
        for (const name of recentItems.top(3)) {
          const again: QuickAddIntent = { kind: 'shopping', items: [{ name, quantity: 1 }], list, explicit: true };
          quick.push({
            id: `quick-add-again-${name}`,
            group: 'Add again',
            label: name,
            detail: `to ${list.name}`,
            icon: Plus,
            run: previewOf(again),
          });
        }
      }
      for (const target of (['feeding', 'item', 'chore'] as const).filter((candidate) => !sheetShown && permissions[MODE_PERMISSION[candidate]])) {
        quick.push({
          id: `quick-add-mode-empty-${target}`,
          group: 'Quick add',
          label: target === 'feeding' ? 'Log a feeding…' : target === 'item' ? 'Add a shopping item…' : 'Add a chore…',
          icon: target === 'feeding' ? PawPrint : target === 'item' ? ShoppingCart : CheckSquare,
          run: () => {
            invalidateAi();
            setModeText('');
            setMode(target);
          },
        });
      }
    }
    // A pet, an asset or vehicle, or a product as the best result offers what is likely next
    // (QA3-5), under it; never for a question, a negation, an everyday sentence or a
    // request the parser read (those have their own rows).
    const plainSearch = reading.kind === 'action' && !everyday && !clauses && (!intent || (intent.kind === 'shopping' && !intent.explicit));
    const focus = plainSearch && !index.loading ? actionFocus(found, search) : null;
    const resultOptions: Option[] = focus ? resultActions(focus, resultContext).map((action: ResultAction<ScheduleCompletionTarget>) => {
      const act = action.act;
      const base = { id: `result-${action.id}`, group: `Actions for ${focus.label}`, label: action.label, detail: action.detail };
      const pending = (next: EverydayIntent<ScheduleCompletionTarget>) => () => {
        invalidateAi();
        picks.record([focus.id]);
        setEverydayPending(next);
      };
      switch (act.kind) {
        case 'feed': {
          const fed = quickContext ? parseQuickAdd(`fed ${act.pet.name}`, { ...quickContext, now: householdWallClock(household?.timeZone) }) : null;
          const feeding = fed?.kind === 'feeding' && fed.pet.id === act.pet.id ? fed : null;
          return { ...base, detail: feeding ? describeIntent(feeding, self).detail : undefined, icon: PawPrint, run: feeding ? previewOf(feeding) : () => navigate(focus.href) };
        }
        case 'dose': return { ...base, icon: PawPrint, run: pending({ kind: 'dose', pet: act.pet, courses: [act.course] }) };
        case 'walk': return { ...base, icon: PawPrint, run: pending({ kind: 'care', pets: [act.pet], activity: 'Walk', notes: '' }) };
        case 'service': return { ...base, icon: Wrench, run: pending({ kind: 'service', schedules: [act.schedule], mileage: null, words: act.schedule.name }) };
        case 'pantry': return { ...base, icon: ShoppingCart, run: pending({ kind: 'pantry', products: [act.product], all: false, words: act.product.name }) };
        case 'ask': return { ...base, icon: MessageCircleQuestion, run: () => { invalidateAi(); setText(act.text); } };
        default: return { ...base, icon: groupIcons[focus.group], run: () => { picks.record([focus.id]); navigate(act.href); } };
      }
    }) : [];

    // Reading with AI uses a daily AI request, so Enter picks it first only when
    // nothing else matches; otherwise it is the last choice.
    const others = answers.length + quick.length + records.length + pageOptions.length + trailing.length;
    const ai: Option[] = offerAi ? [{
      id: 'quick-add-ai',
      group: others > 0 ? 'Ask AI' : 'Quick add',
      label: `Read “${typed.length > 60 ? `${typed.slice(0, 57)}…` : typed}” with AI`,
      detail: 'Shows a preview first; uses one AI request',
      icon: Sparkles,
      run: () => void readWithAi(),
    }] : [];
    // Group, then rank: each group's options stay together (QA-5).
    // The actions sit right under their result's group.
    const shown = focus ? [...records.filter((option) => option.group === focus.group), ...resultOptions, ...records.filter((option) => option.group !== focus.group)] : records;
    return groupContiguous([...answers, ...quick, ...shown, ...pageOptions, ...trailing, ...ai]);
  }, [text, reading, sheet, permissions, index.entries, index.products, index.loading, index.choreSource, index.lists, index.unreadItemLists, index.aliases, intent, self, navigate, offerAi, readWithAi, invalidateAi, bareOffer, quickContext, picks, recentItems, clauses, assignable, currentUser, household?.timeZone, fedLines, everyday, index.pantry, resultContext]);

  const active = Math.min(activeChoice, Math.max(0, options.length - 1));

  // Keep the active option visible as arrow keys move past the list's edge
  // (aria-activedescendant already points at it; this moves the scroll box only).
  const activeOptionId = options[active] ? optionId(active) : null;
  useEffect(() => {
    if (!activeOptionId) return;
    document.getElementById(activeOptionId)?.scrollIntoView({ block: 'nearest' });
  }, [activeOptionId]);

  const heard = useCallback((spoken: string, final: boolean) => {
    invalidateAi();
    setText(spoken);
    setActive(0);
    if (final) {
      setVoiceFinal(true);
      if (!coarse) inputRef.current?.focus();
    }
  }, [invalidateAi, coarse]);
  // The mic's own tap starts listening (never outside a gesture: QA-16).
  const listen = useCallback(() => voice.start(heard), [voice, heard]);

  useEffect(() => {
    // Opened by the header's Speak button or the tab bar's long-press: take over the
    // session their tap started.
    if (open && startVoice && voice.supported) voice.adopt(heard);
    // Only on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, startVoice, voice.supported]);

  useEffect(() => {
    if (!open && voice.listening) voice.stop();
  }, [open, voice]);

  /**
   * The "Added to the list" toast, for entries confirmed at once or late: entries merged
   * into an item still needed say so ("already on the list", QA-9), and what the server
   * confirmed can be undone for 10 seconds. Only a durable local copy may say "saved on
   * this device", and it gets no Undo; in a save that holds both, Undo takes back only
   * the entries the server confirmed, and says which (`undoNames`).
   */
  const shoppingSavedToast = (householdId: string, list: { id: string; name: string }, names: string[], saved: { undo: ItemUndo[]; undoNames?: string[]; mergedNames: string[]; queued: boolean }) => {
    const undoItems = saved.undo;
    const copy = shoppingSavedCopy({ names, listName: list.name, undoNames: saved.undoNames ?? names, mergedNames: saved.mergedNames, queued: saved.queued });
    const { dismiss } = toast({
      title: copy.title,
      description: copy.description,
      ...(undoItems.length > 0 ? {
        duration: QUICK_ADD_UNDO_MS,
        action: (
          <ToastAction
            altText={copy.undoLabel}
            onClick={async () => {
              dismiss();
              try {
                const undone = await undoShoppingAdd(householdId, list.id, undoItems);
                notifyDataChanged({ module: 'shopping', householdId, listId: list.id });
                const kept = undoKeptToast(undone, 'items');
                if (kept) toast(kept);
              } catch (error) {
                toastError(error, "Couldn't undo");
              }
            }}
          >
            Undo
          </ToastAction>
        ),
      } : {}),
    });
  };

  // `entry` is what to save when it is not yet the state's `pending` (Item mode
  // saves on Enter: it shows the preview for the save status and calls this).
  const confirm = async (choices: PreviewChoices, entry?: QuickAddIntent) => {
    const householdId = currentUser?.householdId;
    const current = entry ?? pending;
    if (!current || !householdId || !currentUser) return;
    const lateError = (error: unknown) => toastError(error, 'Could not sync');
    setSaving(true);
    try {
      if (current.kind === 'shopping' && current.list) {
        const list = current.list;
        const outcome = await addShoppingItems(householdId, list, current.items, lateError);
        if (outcome.saved.length > 0) {
          recentItems.record(outcome.saved.map((item) => item.name));
          notifyDataChanged({ module: 'shopping', householdId, listId: list.id });
          shoppingSavedToast(householdId, list, outcome.saved.map((item) => item.name), outcome);
          playFeedback('add');
        }
        if (outcome.unconfirmed.length > 0) {
          // Not confirmed: keep them (and any failures) in the preview, say so, and
          // decide when they settle. Closing the palette meanwhile drops nothing:
          // a late failure is still reported through lateError.
          const token = shoppingSettles.begin();
          setPending({ ...current, items: [...outcome.unconfirmed, ...outcome.failed] });
          setUnconfirmedMessage(unconfirmedShoppingMessage(outcome));
          setRetryMessage(outcome.failed.length > 0 ? `${quickAddRetryMessage(outcome.failed)} ${friendlyError(outcome.firstError)}` : null);
          void outcome.settled.then(({ failed: lateFailed, undo: lateUndo, mergedNames: lateMerged }) => {
            // The toast is always delivered; the preview is updated (or the palette
            // closed) only while this is still the active preview of this instance,
            // so a palette dismissed and reopened meanwhile is never closed by it.
            const plan = planUnconfirmedSettlement(outcome.unconfirmed, outcome.failed, lateFailed, shoppingSettles.isActive(token));
            if (plan.confirmed.length > 0) {
              notifyDataChanged({ module: 'shopping', householdId, listId: list.id });
              // Late confirmations get the same toast, with Undo (QA-9).
              shoppingSavedToast(householdId, list, plan.confirmed.map((item) => item.name), { undo: lateUndo, mergedNames: lateMerged, queued: false });
            }
            if (plan.next === 'ignore') return;
            setUnconfirmedMessage(null);
            if (plan.next === 'close') {
              close();
              return;
            }
            setPending((current) => current && current.kind === 'shopping' ? { ...current, items: plan.remaining } : current);
            setRetryMessage(quickAddRetryMessage(plan.remaining));
          });
          return;
        }
        if (outcome.failed.length > 0) {
          // Keep only what failed, so Confirm retries those and never re-adds the saved ones.
          setPending({ ...current, items: outcome.failed });
          setRetryMessage(`${quickAddRetryMessage(outcome.failed)} ${friendlyError(outcome.firstError)}`);
          return;
        }
        close();
        return;
      } else if (current.kind === 'feeding') {
        const portion = feedingPortion(current);
        const pet = current.pet;
        const timeZone = household?.timeZone ?? null;
        if (feedOp.current?.intent !== current) feedOp.current = { intent: current, opId: newFeedOpId() };
        // "fed Pixel 20 minutes ago" (QA3-4): that earlier time, refused as Pets' "Fed earlier" refuses it.
        let backdatedAt: Date | undefined;
        if (current.minutesAgo) {
          const at = new Date();
          const check = checkEarlierTime(earlierChoice(current.minutesAgo, at, timeZone).at, at, timeZone);
          if (!check.ok) {
            setRetryMessage(EARLIER_REFUSALS[check.reason]);
            return;
          }
          backdatedAt = check.backdatedAt;
        }
        const result = await logFeeding({
          householdId,
          petId: pet.id,
          amount: portion.amount,
          unit: portion.unit,
          viewer: currentUser,
          timeZone,
          opId: feedOp.current.opId,
          confirm: feedAgain && feedAgain.intent === current ? feedAgain.confirm : null,
          // No amount typed: the meal slot's own portion (PE-22d); a typed amount is kept.
          portionFromSlot: current.amount === null,
          food: current.food ?? null,
          ...(backdatedAt ? { backdatedAt } : {}),
          onLateError: lateError,
        });
        if (result.status === 'needsConfirm') {
          // Ask in the preview; Confirm then reads "Feed again". A stale answer asks again.
          const since = result.staleConfirm ? 'Someone fed since you were asked. ' : '';
          setFeedAgain({
            intent: current,
            prompt: `${since}${feedAgainPrompt(result, pet.name, new Date(), currentUser.uid, timeZone)}`,
            confirm: feedConfirmOf(result),
          });
          return;
        }
        notifyDataChanged({ module: 'pets', householdId, petId: pet.id });
        const { dismiss } = toast({
          // One Undo per pet (PE-8i): feeding another pet keeps this one.
          group: petFeedToastGroup(pet.id),
          duration: FEED_UNDO_MS,
          ...(result.status === 'queued'
            ? waitingWriteCopy(result.durable, { title: 'Saved on this device', description: `Couldn't check whether someone else fed ${pet.name}.` }, `${pet.name}'s feeding is waiting to send.`)
            : { title: 'Feeding logged', description: result.slot ? `${pet.name}'s ${result.slot.name.toLowerCase()} has been logged.` : `${pet.name} has been fed.` }),
          action: (
            <ToastAction
              altText={`Undo feeding for ${pet.name}`}
              onClick={async () => {
                dismiss();
                try {
                  await undoFeedPress({ householdId, uid: currentUser.uid, opId: result.logId });
                  notifyDataChanged({ module: 'pets', householdId, petId: pet.id });
                } catch (error) {
                  toastError(error, "Couldn't undo the feeding");
                }
              }}
            >
              Undo
            </ToastAction>
          ),
        });
      } else if (current.kind === 'chore') {
        // Without chores.assign the chore can only be yours (as in the Add Chore dialog).
        const { assignee } = resolveChoreAssignee(choices.assignee ?? current.assignee, assignable, self);
        if (!assignee) throw new Error('missing-assignee');
        const room = choices.room;
        if (current.repeat) {
          const { status } = await createRepeatingChore({ householdId, viewer: currentUser, task: current.task, repeat: current.repeat, firstDay: current.dueDate, assignee, room, onLateError: lateError });
          notifyDataChanged({ module: 'chores', householdId });
          toast({ title: status === 'queued' ? 'Saved offline' : 'Repeating chore added', description: status === 'queued' ? `${current.task} will sync when you're back online.` : `${current.task}, ${describeRepeat(current.repeat)}, for ${assignee.name}.` });
        } else {
          const { choreId, status } = await createOneTimeChore({ householdId, viewer: currentUser, task: current.task, dueDate: current.dueDate, assignee, room, onLateError: lateError });
          notifyDataChanged({ module: 'chores', householdId, choreId });
          const task = current.task;
          // Undo for 10 seconds once the server has it (QA-9); a queued chore has none.
          const { dismiss } = toast({
            title: status === 'queued' ? 'Saved offline' : 'Chore added',
            description: status === 'queued' ? `${task} will sync when you're back online.` : `${task} for ${assignee.name}.`,
            ...(status === 'saved' ? {
              duration: QUICK_ADD_UNDO_MS,
              action: (
                <ToastAction
                  altText={`Undo adding ${task}`}
                  onClick={async () => {
                    dismiss();
                    try {
                      const undone = await undoOneTimeChore(householdId, choreId);
                      notifyDataChanged({ module: 'chores', householdId, choreId });
                      const kept = undoKeptToast(undone, 'chore', task);
                      if (kept) toast(kept);
                    } catch (error) {
                      toastError(error, "Couldn't undo");
                    }
                  }}
                >
                  Undo
                </ToastAction>
              ),
            } : {}),
          });
        }
      } else if (current.kind === 'maintenance') {
        const held = maintenanceOp.current?.intent === current ? maintenanceOp.current.request : null;
        const result = await logMaintenance({
          householdId, title: current.title, mileage: current.mileage, target: choices.target, timeZone: household?.timeZone ?? null, held, onLateError: lateError,
        });
        if (result.status === 'no_answer' || result.status === 'needs_connection') {
          // Unknown outcome: the preview stays open and Confirm resends the same request.
          maintenanceOp.current = { intent: current, request: result.request };
          setRetryMessage(result.status === 'no_answer'
            ? `${NO_ANSWER_MESSAGE} Confirm checks again without saving it twice.`
            : 'Needs a connection to check whether it was saved. Confirm again once you are back online.');
          return;
        }
        maintenanceOp.current = null;
        if (result.status === 'failed') {
          setRetryMessage(result.message);
          return;
        }
        const { status, values } = result;
        notifyDataChanged({ module: 'maintenance', householdId });
        // Named only when it is the record the log was saved for (a resent request keeps its first target).
        const chosenId = choices.target?.kind === 'vehicle' ? choices.target.vehicle.id : choices.target?.kind === 'asset' ? choices.target.asset.id : undefined;
        const where = (values.vehicleId ?? values.assetId) === chosenId ? targetName(choices.target) : null;
        // Maintenance's own log Undo (by op id) when the server saved it (QA-9), only for what is
        // left of the server's window: a resent request answered by a replay, or a slow answer, has less.
        const undoFor = result.status === 'saved' && result.opId ? undoOfferMs(result.undoMs) : null;
        const opId = undoFor !== null && result.status === 'saved' ? result.opId : undefined;
        const { dismiss } = toast({
          title: status === 'queued' ? 'Saved offline' : 'Maintenance logged',
          description: `${current.title}${where ? ` for ${where}` : ''}${current.mileage ? ` at ${current.mileage.toLocaleString()} miles` : ''}.`,
          ...(opId && undoFor !== null ? {
            duration: undoFor,
            action: (
              <ToastAction
                altText={`Undo logging ${current.title}`}
                onClick={async () => {
                  dismiss();
                  try {
                    // A refusal (edited, files attached, too late) is said, never shown as done.
                    const answer = maintenanceUndoToast(await undoQuickMaintenance(householdId, opId));
                    if (answer.undone) notifyDataChanged({ module: 'maintenance', householdId });
                    toast({ title: answer.title, description: answer.description });
                  } catch (error) {
                    toastError(error, "Couldn't undo");
                  }
                }}
              >
                Undo
              </ToastAction>
            ),
          } : {}),
        });
      }
      playFeedback('add');
      close();
    } catch (error) {
      toastError(error, 'Could not save');
    } finally {
      setSaving(false);
    }
  };

  // Several things at once (QA-25): each is saved through its module's own path, in
  // turn; whatever could not be saved stays in the stack with the reason. Shopping
  // entries still sending never hold up the entries after them: they stay in the stack
  // (Confirm off) until they settle, so they are never added twice.
  const saveBatch = async () => {
    const householdId = currentUser?.householdId;
    if (!batch || !householdId || !currentUser) return;
    const lateError = (error: unknown) => toastError(error, 'Could not sync');
    const timeZone = household?.timeZone ?? null;
    const left: QuickAddIntent[] = [];
    const notes: string[] = [];
    const saved: string[] = [];
    // Undo for what the server confirmed, as the single preview offers it (QA-9).
    const undos: Array<BatchUndoEntry & { modules: DataChangedModule[]; run: () => Promise<BatchUndoResult> }> = [];
    const waits: Array<{ entry: Extract<QuickAddIntent, { kind: 'shopping' }>; list: NonNullable<Extract<QuickAddIntent, { kind: 'shopping' }>['list']>; outcome: Awaited<ReturnType<typeof addShoppingItems>>; waiting: QuickAddIntent }> = [];
    setSaving(true);
    for (const entry of batch.intents) {
      const title = describeIntent(entry, self).title;
      try {
        if (entry.kind === 'shopping' && entry.list) {
          const list = entry.list;
          const outcome = await addShoppingItems(householdId, list, entry.items, lateError);
          if (outcome.saved.length > 0) {
            recentItems.record(outcome.saved.map((item) => item.name));
            notifyDataChanged({ module: 'shopping', householdId, listId: list.id });
            if (outcome.undo.length > 0) {
              const name = outcome.undoNames.join(', ');
              undos.push({
                name, expiresAtMs: Date.now() + QUICK_ADD_UNDO_MS, modules: ['shopping'],
                run: async () => {
                  const kept = undoKeptToast(await undoShoppingAdd(householdId, list.id, outcome.undo), 'items');
                  return kept ? { name, outcome: 'kept', reason: kept.description } : { name, outcome: 'undone' };
                },
              });
            }
          }
          if (outcome.failed.length > 0) {
            left.push({ ...entry, items: outcome.failed });
            notes.push(`${quickAddRetryMessage(outcome.failed) ?? ''} ${friendlyError(outcome.firstError)}`.trim());
          }
          if (outcome.unconfirmed.length > 0) waits.push({ entry, list, outcome, waiting: { ...entry, items: outcome.unconfirmed } });
          // What was saved is announced (with its Undo) even when the rest of the clause stays to retry.
          if (outcome.unconfirmed.length === 0 && outcome.failed.length === 0) saved.push(title);
          else if (outcome.saved.length > 0) saved.push(`${outcome.saved.map((item) => item.name).join(', ')} on ${list.name}`);
        } else if (entry.kind === 'feeding') {
          const portion = feedingPortion(entry);
          const pet = entry.pet;
          // "fed Maple and Oreo 20 minutes ago" (QA3-4): each at that earlier time, or kept with why.
          const at = new Date();
          const earlier = entry.minutesAgo ? checkEarlierTime(earlierChoice(entry.minutesAgo, at, timeZone).at, at, timeZone) : null;
          if (earlier && !earlier.ok) {
            left.push(entry);
            notes.push(`${pet.name}: ${EARLIER_REFUSALS[earlier.reason]}`);
            continue;
          }
          const result = await logFeeding({
            householdId, petId: pet.id, amount: portion.amount, unit: portion.unit, viewer: currentUser, timeZone,
            opId: newFeedOpId(), confirm: null, portionFromSlot: entry.amount === null, food: entry.food ?? null,
            ...(earlier?.ok && earlier.backdatedAt ? { backdatedAt: earlier.backdatedAt } : {}), onLateError: lateError,
          });
          if (result.status === 'needsConfirm') {
            // Never a second feeding from a stack: the double-feed check wins (PE-23).
            left.push(entry);
            notes.push(`${pet.name} was fed recently. Log it on its own to feed again.`);
          } else {
            notifyDataChanged({ module: 'pets', householdId, petId: pet.id });
            saved.push(title);
            undos.push({
              name: title, expiresAtMs: Date.now() + FEED_UNDO_MS, modules: ['pets'],
              run: async () => {
                await undoFeedPress({ householdId, uid: currentUser.uid, opId: result.logId });
                return { name: title, outcome: 'undone' };
              },
            });
          }
        } else if (entry.kind === 'chore') {
          const { assignee } = resolveChoreAssignee(entry.assignee, assignable, self);
          if (!assignee) throw new Error('missing-assignee');
          if (entry.repeat) {
            await createRepeatingChore({ householdId, viewer: currentUser, task: entry.task, repeat: entry.repeat, firstDay: entry.dueDate, assignee, room: entry.room ?? null, onLateError: lateError });
          } else {
            const { choreId, status } = await createOneTimeChore({ householdId, viewer: currentUser, task: entry.task, dueDate: entry.dueDate, assignee, room: entry.room ?? null, onLateError: lateError });
            // A one-time chore the server has can be taken back; a queued or repeating one cannot.
            if (status === 'saved') {
              const task = entry.task;
              undos.push({
                name: task, expiresAtMs: Date.now() + QUICK_ADD_UNDO_MS, modules: ['chores'],
                run: async () => {
                  const kept = undoKeptToast(await undoOneTimeChore(householdId, choreId), 'chore', task);
                  return kept ? { name: task, outcome: 'kept', reason: kept.description } : { name: task, outcome: 'undone' };
                },
              });
            }
          }
          notifyDataChanged({ module: 'chores', householdId });
          saved.push(title);
        } else if (entry.kind === 'maintenance') {
          const result = await logMaintenance({ householdId, title: entry.title, mileage: entry.mileage, target: entry.target ?? null, timeZone, held: null, onLateError: lateError });
          if (result.status === 'saved' || result.status === 'queued') {
            notifyDataChanged({ module: 'maintenance', householdId });
            saved.push(title);
            // Maintenance's own log Undo by op id, for what is left of the server's window.
            const windowMs = result.status === 'saved' && result.opId ? undoOfferMs(result.undoMs) : null;
            if (result.status === 'saved' && result.opId && windowMs !== null) {
              const opId = result.opId;
              undos.push({
                name: title, expiresAtMs: Date.now() + windowMs, modules: ['maintenance'],
                run: async () => {
                  const answer = maintenanceUndoToast(await undoQuickMaintenance(householdId, opId));
                  return answer.undone ? { name: title, outcome: 'undone' } : { name: title, outcome: 'kept', reason: answer.description ?? answer.title };
                },
              });
            }
          } else {
            // Unknown outcome or a refusal: never resent from a stack (it could save twice).
            notes.push(result.status === 'failed' ? `${entry.title}: ${result.message}` : `${entry.title}: no answer from the server. Check Maintenance before adding it again.`);
          }
        }
      } catch (error) {
        left.push(entry);
        notes.push(`${title}: ${friendlyError(error)}`);
      }
    }
    setSaving(false);
    if (saved.length > 0) {
      // Each window started when its entry was saved, so a slow entry after it shortens it.
      const offer = batchUndoOffer(undos, saved.length, Date.now());
      const live = offer?.live ?? [];
      const { dismiss } = toast({
        title: `Added ${saved.length} ${saved.length === 1 ? 'thing' : 'things'}`,
        description: [saved.join(' · '), offer?.note].filter(Boolean).join(' '),
        ...(offer ? {
          duration: offer.durationMs,
          action: (
            <ToastAction
              altText={`Undo adding ${live.map((entry) => entry.name).join(', ')}`}
              onClick={async () => {
                dismiss();
                const results: BatchUndoResult[] = [];
                for (const entry of live) {
                  try {
                    results.push(await entry.run());
                  } catch (error) {
                    results.push({ name: entry.name, outcome: 'failed', reason: friendlyError(error) });
                  }
                }
                for (const changed of new Set(live.flatMap((entry) => entry.modules))) notifyDataChanged({ module: changed, householdId });
                const answer = batchUndoToast(results);
                toast({ title: answer.title, description: answer.description, ...(answer.failed ? { variant: 'destructive' as const } : {}) });
              }}
            >
              Undo
            </ToastAction>
          ),
        } : {}),
      });
      playFeedback('add');
    }
    if (waits.length === 0) {
      if (left.length === 0 && notes.length === 0) {
        close();
        return;
      }
      setBatch({ intents: left, notes, restricted: batch.restricted });
      return;
    }
    // Still sending: those entries stay (Confirm and Back off) until they settle, like
    // the single preview's "Still sending…" (closing the palette meanwhile loses nothing:
    // late failures are reported through lateError and late confirmations get their toast).
    const token = shoppingSettles.begin();
    const waiting = waits.map((wait) => wait.waiting);
    setBatch({ intents: [...left, ...waiting], notes, restricted: batch.restricted });
    setBatchStatus(unconfirmedShoppingMessage(waits[0].outcome));
    const settled = await Promise.all(waits.map(async (wait) => ({ wait, late: await wait.outcome.settled })));
    const stillFailed: QuickAddIntent[] = [];
    const lateNotes: string[] = [];
    for (const { wait, late } of settled) {
      const plan = planUnconfirmedSettlement(wait.outcome.unconfirmed, [], late.failed, true);
      if (plan.confirmed.length > 0) {
        notifyDataChanged({ module: 'shopping', householdId, listId: wait.list.id });
        shoppingSavedToast(householdId, wait.list, plan.confirmed.map((item) => item.name), { undo: late.undo, mergedNames: late.mergedNames, queued: false });
      }
      if (plan.remaining.length > 0) {
        stillFailed.push({ ...wait.entry, items: plan.remaining });
        lateNotes.push(quickAddRetryMessage(plan.remaining) ?? '');
      }
    }
    if (!shoppingSettles.isActive(token)) return;
    setBatchStatus(null);
    const remaining = [...left, ...stillFailed];
    const allNotes = [...notes, ...lateNotes];
    if (remaining.length === 0 && allNotes.filter(Boolean).length === 0) {
      close();
      return;
    }
    setBatch({ intents: remaining, notes: allNotes, restricted: batch.restricted });
  };

  const onScanned = async (barcode: string) => {
    const householdId = currentUser?.householdId;
    // Each lookup belongs to one revision: typing, opening a preview or a stack, going
    // back or a newer scan makes it stale, so a late answer never replaces what the
    // member is looking at now.
    const revision = scanRequests.next();
    setScan({ open: false, status: 'looking' });
    if (!householdId) return;
    const current = () => scanRequests.isCurrent(revision);
    try {
      // The same lookup as Shopping and Pantry scans (household library first).
      const result = unwrapAiActionResult(await lookupBarcode({ barcode }, await getAiActionContext(householdId)));
      if (!current()) return;
      scanRequests.settle(revision);
      const outcome = scanLookupOutcome(result, index.lists, index.shoppingDestinationId);
      const scanned = 'intent' in outcome ? permitted(outcome.intent) : null;
      if (!scanned) {
        setScan({ open: false, status: 'miss', message: 'message' in outcome ? outcome.message : "You can't add items to a shopping list here." });
        return;
      }
      setScan({ open: false, status: 'idle' });
      invalidateAi();
      setPendingFromAi(false);
      setPending(scanned);
    } catch (error) {
      if (!current()) return;
      scanRequests.settle(revision);
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      setScan({ open: false, status: 'error', message: scanLookupErrorMessage(error, offline) ?? friendlyError(error) });
    }
  };
  const canScan = Boolean(permissions['shopping.edit']) && index.lists.length > 0;

  // Item mode: Enter saves at once through the same shopping save as Confirm; the
  // preview shows its status (still sending, failures to retry) when there is one.
  const saveFromMode = (entry: QuickAddIntent) => {
    // An item that only resembles a needed one is asked about first (SH3-4): the preview asks.
    if (entry.kind === 'shopping' && entry.list && !isBrowserOffline() && choicesToAsk(entry.items, forList(index.products, entry.list.id), { aliases: index.aliases }).length > 0) {
      toPreview(entry);
      return;
    }
    invalidateAi();
    setPendingFromAi(false);
    setRetryMessage(null);
    setPending(entry);
    void confirm(NO_CHOICES, entry);
  };
  const toPreview = (entry: QuickAddIntent) => {
    invalidateAi();
    setPendingFromAi(false);
    setRetryMessage(null);
    setPending(entry);
  };
  const typeInstead = () => {
    setMode(null);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // While an IME is composing, Enter and the arrows pick and confirm candidates.
    if (isComposingKey(event)) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive(options.length ? (active + 1) % options.length : 0);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive(options.length ? (active - 1 + options.length) % options.length : 0);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      options[active]?.run();
    }
  };

  // Options are grouped (`groupContiguous`); each group is a labelled `role="group"`
  // so its name is heard (QA-20).
  const grouped: Array<{ group: string; rows: ReactNode[] }> = [];
  options.forEach((option, i) => {
    if (grouped[grouped.length - 1]?.group !== option.group) grouped.push({ group: option.group, rows: [] });
    const rows = grouped[grouped.length - 1].rows;
    const Icon = option.icon;
    rows.push(
      <li
        key={option.id}
        id={optionId(i)}
        role="option"
        aria-selected={i === active}
        data-testid={option.id === 'quick-add' ? 'palette-quick-add' : option.id === 'quick-add-match' ? 'palette-quick-add-match' : undefined}
        onPointerMove={() => setActive(i)}
        onClick={() => option.run()}
        className={cn(
          'mx-1 flex cursor-pointer items-center gap-3 rounded-md px-2 py-2 text-sm coarse:min-h-12',
          i === active ? 'bg-accent text-accent-foreground' : 'text-foreground',
        )}
      >
        <Icon aria-hidden className={cn('h-4 w-4 shrink-0', option.id === 'quick-add' ? 'text-primary' : 'text-muted-foreground')} />
        <span className="min-w-0 flex-1">
          <span className="block truncate">{option.label}</span>
          {option.detail && <span className="block truncate text-xs text-muted-foreground">{option.detail}</span>}
        </span>
        {option.hint && <kbd className="hidden shrink-0 rounded border bg-muted px-1.5 text-[11px] text-muted-foreground sm:inline coarse:hidden">{option.hint}</kbd>}
      </li>,
    );
  });
  const listItems: ReactNode[] = grouped.map(({ group, rows }, at) => (
    <li key={`group-${group}`} role="presentation">
      <div id={`${listId}-group-${at}`} role="presentation" className="px-3 pb-1 pt-3 text-xs font-medium text-muted-foreground">{group}</div>
      <ul role="group" aria-labelledby={`${listId}-group-${at}`}>{rows}</ul>
    </li>
  ));
  const announcement = index.loading ? 'Loading…' : resultsAnnouncement(options);
  // The phone quick-add sheet's actions (SL3-1): the frequent adds, one tap each, only
  // those this member may use. "Message house" opens Message mode (HO3-5), for owners
  // and admins as on the server; the form on Household > Overview stays.
  const ownerOrAdmin = Boolean(currentMember && (currentMember.status ?? 'active') === 'active' && (currentMember.role === 'owner' || currentMember.role === 'admin'));
  const openMode = (target: PaletteMode) => () => {
    invalidateAi();
    setModeText('');
    setMode(target);
  };
  const sheetActions: Array<{ id: string; label: string; icon: LucideIcon; run: () => void }> = [
    ...(permissions['chores.create'] ? [{ id: 'chore', label: 'Add chore', icon: CheckSquare, run: openMode('chore') }] : []),
    ...(permissions['shopping.edit'] ? [{ id: 'item', label: 'Add groceries', icon: ShoppingCart, run: openMode('item') }] : []),
    ...(permissions['pets.addLogs'] ? [{ id: 'feeding', label: 'Feed pets', icon: PawPrint, run: openMode('feeding') }] : []),
    ...(permissions['maintenance.createLogs'] ? [{ id: 'maintenance', label: 'Log maintenance', icon: Wrench, run: () => navigate(MAINTENANCE_LOGS_HREF) }] : []),
    ...(canScan ? [{ id: 'scan', label: 'Scan barcode', icon: ScanBarcode, run: () => setScan({ open: true, status: 'idle' }) }] : []),
    ...(ownerOrAdmin && permissions['household.view'] ? [{ id: 'message', label: 'Message house', icon: Megaphone, run: openMode('message') }] : []),
  ];
  const showSheetActions = sheet && !text.trim() && sheetActions.length > 0;
  // Why nothing is offered for a question without an answer, or for a negation (QA3-1).
  const readingNote = index.loading ? null
    : reading.kind === 'negation' ? 'Nothing will be added.'
      : reading.kind === 'question' && !options.some((option) => option.group === 'Answer')
        ? 'That reads as a question, so nothing is added. Ask what is due, when a pet was fed, or what is on a list.'
        : null;
  // The results listbox; the phone sheet (SL3-1) shows it above the search field.
  const resultsList = (
    <Stagger as="ul" id={listId} role="listbox" aria-label="Results" className="max-h-[min(60vh,24rem,calc(var(--dialog-max-h)_-_var(--keyboard-inset,0px)_-_8rem))] overflow-y-auto pb-2 md:max-h-[min(60vh,30rem,calc(var(--dialog-max-h)_-_var(--keyboard-inset,0px)_-_8rem))]">
      {listItems.length > 0 || (sheet && showSheetActions) ? listItems : (
        <li role="presentation" className="px-4 py-6 text-center text-sm text-muted-foreground">
          {index.loading ? 'Loading…' : reading.kind === 'question' || reading.kind === 'negation' ? 'Nothing else matches.' : 'No matches. Try “add milk” or “chore vacuum tomorrow”.'}
        </li>
      )}
    </Stagger>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        hideClose
        // Wider on tablets, and on a touch screen high up so the on-screen keyboard leaves
        // the top results visible (QA-14); the list shrinks by `--keyboard-inset`.
        // The phone quick-add sheet (SL3-1) is a bottom sheet below 640 px, lifted above the
        // on-screen keyboard (`phoneSheet`), with its search field at the bottom.
        phoneSheet={sheet}
        className={cn('top-[12%] max-w-lg translate-y-0 gap-0 overflow-hidden p-0 sm:top-[15%] md:max-w-2xl', !sheet && 'coarse:top-2')}
        data-testid="command-palette"
        data-sheet={sheet || undefined}
        // Feeding mode has no field: focus waits on the dialog until its pets have loaded,
        // and FeedingMode then puts it on the first pet (never on "Search or type instead").
        onOpenAutoFocus={(event) => {
          // Opened by voice on a touch screen, nothing takes focus either, so no keyboard rises (QA-14).
          // Nor as the phone sheet: its actions come first, the keyboard only when the field is tapped (SL3-1).
          const holdFocus = (mode === 'feeding' && !pending) || (coarse && (startVoice || sheet) && !mode);
          if (!holdFocus) return;
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)?.focus();
        }}
        // Focus goes back to what opened the palette, never to <body> (QA-5).
        onCloseAutoFocus={(event) => {
          if (!returnFocus || !returnFocus.isConnected || returnFocus.closest('[aria-hidden="true"]')) return;
          event.preventDefault();
          returnFocus.focus();
        }}
        // Escape during IME composition cancels the composition, not the palette.
        onEscapeKeyDown={(event) => {
          if (isComposingKey(event)) event.preventDefault();
        }}
      >
        <DialogTitle className="sr-only">Search or quick add</DialogTitle>
        <DialogDescription className="sr-only">
          Search HomeHub, or type a sentence like &quot;milk and eggs to groceries&quot;, &quot;fed Maple&quot; or &quot;vacuum Friday for Sam&quot;.
        </DialogDescription>
        {everydayPending && currentUser?.householdId ? (
          <EverydayPreview
            intent={everydayPending}
            householdId={currentUser.householdId}
            user={{ uid: currentUser.uid, name: loggerName(currentUser) }}
            timeZone={household?.timeZone ?? null}
            courseViews={courseViews}
            messageBlocker={messageBlocker}
            onBack={() => {
              setEverydayPending(null);
              window.setTimeout(() => inputRef.current?.focus(), 0);
            }}
            onDone={close}
          />
        ) : batch && !pending ? (
          <BatchPreview
            intents={batch.intents}
            notes={batch.notes}
            restricted={Boolean(batch.restricted)}
            self={self}
            vehicleCount={index.vehicles.length}
            indexLoading={index.loading}
            failedSections={index.failed}
            householdId={currentUser?.householdId ?? null}
            timeZone={household?.timeZone ?? null}
            status={batchStatus}
            onRetryIndex={() => {
              invalidateAi();
              setBatch(null);
              index.retry();
              window.setTimeout(() => inputRef.current?.focus(), 0);
            }}
            saving={saving || batchStatus !== null}
            onRemove={(at) => setBatch((current) => (current ? { ...current, intents: current.intents.filter((_, index) => index !== at) } : current))}
            onBack={() => {
              invalidateAi();
              setBatch(null);
              window.setTimeout(() => inputRef.current?.focus(), 0);
            }}
            onConfirm={() => void saveBatch()}
          />
        ) : pending ? (
          <QuickAddPreview
            // Remounts once the index has loaded, so its choices start from the full records.
            key={index.loading ? 'loading' : 'ready'}
            indexLoading={index.loading}
            failedSections={index.failed}
            // Back to the input and read again: the suggestion is then rebuilt from the full records.
            onRetryIndex={() => {
              invalidateAi();
              setPending(null);
              setPendingFromAi(false);
              setRetryMessage(null);
              index.retry();
              window.setTimeout(() => inputRef.current?.focus(), 0);
            }}
            intent={pending}
            products={pending.kind === 'shopping' && pending.list ? forList(index.products, pending.list.id) : undefined}
            aliases={index.aliases}
            self={self}
            members={assignable}
            rooms={index.rooms}
            vehicles={index.vehicles}
            assets={index.assets}
            fromAi={pendingFromAi}
            saving={saving || unconfirmedMessage !== null}
            message={retryMessage}
            status={unconfirmedMessage}
            notice={feedAgainPromptText}
            context={lastFedText}
            confirmLabel={feedAgainPromptText ? 'Feed again' : undefined}
            onBack={() => {
              shoppingSettles.invalidate();
              setUnconfirmedMessage(null);
              invalidateAi();
              setPending(null);
              setPendingFromAi(false);
              setRetryMessage(null);
              window.setTimeout(() => inputRef.current?.focus(), 0);
            }}
            onConfirm={(choices) => void confirm(choices)}
            // Editable chips (QA-19): an edited intent is a new preview (its own feed op, retry state).
            onEdit={(next) => {
              setRetryMessage(null);
              setPending(next);
            }}
          />
        ) : mode === 'feeding' ? (
          <FeedingMode
            state={feedingModeState({
              canFeed: Boolean(permissions['pets.addLogs']),
              canViewPets: Boolean(permissions['pets.view']),
              loading: index.loading,
              failed: index.failed.includes('pets'),
              pets: index.pets,
            })}
            onRetry={index.retry}
            onFed={close}
            onTypeInstead={typeInstead}
          />
        ) : mode === 'item' ? (
          <ItemMode
            state={itemModeState({
              canAdd: Boolean(permissions['shopping.edit']),
              canViewLists: Boolean(permissions['shopping.view']),
              loading: index.loading,
              failed: index.failed.includes('lists'),
              lists: index.lists,
              destinationId: index.shoppingDestinationId,
            })}
            text={modeText}
            onText={setModeText}
            listId={itemListId}
            onListId={setItemListId}
            onRetry={index.retry}
            onSave={saveFromMode}
            onOpenShopping={() => navigate('/shopping')}
            onTypeInstead={typeInstead}
          />
        ) : mode === 'message' ? (
          <MessageMode
            blocker={currentMember && (currentMember.status ?? 'active') === 'active' ? modeBlocker('message', permissions, currentMember.role) : MODE_COPY.message.denied}
            householdId={currentUser?.householdId ?? null}
            onSent={close}
            onTypeInstead={typeInstead}
          />
        ) : mode === 'chore' ? (
          <ChoreMode
            blocker={modeBlocker('chore', permissions)}
            context={quickContext}
            loading={index.loading}
            text={modeText}
            onText={setModeText}
            onPreview={toPreview}
            onTypeInstead={typeInstead}
          />
        ) : (
          <>
            {sheet && showSheetActions && (
              <nav aria-label="Quick actions" className="border-b px-3 pb-3 pt-4" data-testid="palette-sheet-actions">
                <h2 className="px-1 pb-2 text-sm font-medium text-muted-foreground">Quick add</h2>
                <ul className="grid grid-cols-2 gap-2">
                  {sheetActions.map((action) => {
                    const Icon = action.icon;
                    return (
                      <li key={action.id}>
                        <button
                          type="button"
                          onClick={action.run}
                          className="flex min-h-14 w-full items-center gap-3 rounded-xl border bg-card px-3 py-2 text-left text-base font-medium shadow-raised transition-colors hover:bg-accent"
                          data-testid={`palette-sheet-${action.id}`}
                        >
                          <Icon aria-hidden className="h-5 w-5 shrink-0 text-primary" />
                          <span className="min-w-0 leading-tight">{action.label}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </nav>
            )}
            {sheet && resultsList}
            <div className={cn('flex items-center gap-2 px-3', sheet ? 'border-t' : 'border-b')} data-testid="palette-search-row">
              <Search aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
              <input
                ref={inputRef}
                // Opened by voice, or as the phone's quick-add sheet, on a touch screen: no
                // keyboard until the field is tapped (QA-14, SL3-1).
                autoFocus={!(coarse && (startVoice || sheet))}
                value={text}
                onChange={(event) => {
                  setText(event.target.value);
                  setActive(0);
                  invalidateAi();
                }}
                onKeyDown={onKeyDown}
                role="combobox"
                aria-expanded="true"
                aria-controls={listId}
                aria-activedescendant={activeOptionId ?? undefined}
                aria-autocomplete="list"
                aria-label="Search or quick add"
                placeholder="Search, or type “milk and eggs to groceries”"
                className="h-12 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              />
              {voice.supported && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className={cn('touch-target h-9 w-9 shrink-0', voice.listening && 'text-primary')}
                  aria-label={voice.listening ? 'Stop listening' : 'Speak to quick add'}
                  aria-pressed={voice.listening}
                  onClick={() => (voice.listening ? voice.stop() : listen())}
                >
                  {voice.listening ? <VoiceWave /> : <Mic aria-hidden />}
                </Button>
              )}
              {canScan && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className={cn('touch-target h-9 w-9 shrink-0', scan.open && 'text-primary')}
                  aria-label={scan.open ? 'Stop scanning' : 'Scan a barcode to add'}
                  aria-pressed={scan.open}
                  onClick={() => setScan((current) => ({ open: !current.open, status: 'idle' }))}
                  data-testid="palette-scan"
                >
                  <ScanBarcode aria-hidden />
                </Button>
              )}
              {/* Touch screens have no Esc key: a close button (QA-14). */}
              <Button type="button" variant="ghost" size="icon" className="touch-target hidden h-9 w-9 shrink-0 coarse:inline-flex" aria-label="Close" onClick={close} data-testid="palette-close">
                <X aria-hidden />
              </Button>
            </div>
            {voice.error && <p role="alert" className="border-b px-4 py-2 text-xs text-destructive">{voice.error}</p>}
            {scan.open && (
              <div className="border-b p-3" data-testid="palette-scanner">
                <PaletteScanner onScan={(barcode) => void onScanned(barcode)} />
              </div>
            )}
            <div role="status" aria-live="polite">
              {scan.status === 'looking' && <p className="flex items-center gap-2 border-b px-4 py-2 text-xs text-muted-foreground"><Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" />Looking up the product…</p>}
              {(scan.status === 'miss' || scan.status === 'error') && <p className="border-b px-4 py-2 text-xs text-muted-foreground" data-testid="palette-scan-miss">{scan.message}</p>}
            </div>
            {/* A clear listening state, announced (QA-16). */}
            <div role="status" aria-live="polite" data-testid="palette-voice-status">
              {voice.listening && (
                <div className="flex items-center gap-3 border-b bg-primary/5 px-4 py-3">
                  <span className="text-primary"><VoiceWave /></span>
                  <span className="min-w-0">
                    <span className="block text-sm font-medium">Listening… say something like “fed Maple” or “milk and eggs”.</span>
                    <span className="block text-xs text-muted-foreground">{VOICE_DISCLOSURE}</span>
                  </span>
                </div>
              )}
            </div>
            {startVoice && voice.supported && !voice.listening && !text && (
              <div className="border-b px-4 py-3">
                <Button type="button" size="lg" className="min-h-12 w-full text-base" onClick={listen} data-testid="palette-speak">
                  <Mic aria-hidden className="mr-2 h-5 w-5" />
                  Tap to speak
                </Button>
                <p className="mt-2 text-xs text-muted-foreground">{VOICE_DISCLOSURE}</p>
              </div>
            )}
            <div role="status" aria-live="polite" data-testid="palette-ai-status">
              {aiState.status === 'reading' && (
                <p className="flex items-center gap-2 border-b px-4 py-2 text-xs text-muted-foreground">
                  <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" />
                  Reading it with AI…
                  {/* Cancel drops the answer (QA-21); the request already sent still counts toward the daily limit. */}
                  <Button type="button" variant="ghost" size="sm" className="touch-target ml-auto h-7 px-2 text-xs" onClick={invalidateAi} data-testid="palette-ai-cancel">
                    Cancel
                  </Button>
                </p>
              )}
              {aiState.status === 'none' && (
                <p className="border-b px-4 py-2 text-xs text-muted-foreground">AI could not read that as something to add. Try “chore vacuum Friday” or search instead.</p>
              )}
              {aiState.status === 'error' && <p className="border-b px-4 py-2 text-xs text-destructive">{aiState.message}</p>}
            </div>
            {/* A question or a negation never prepares anything (QA3-1); say so when there is no answer to show. */}
            <div role="status" aria-live="polite" data-testid="palette-reading-note">
              {readingNote && <p className="border-b px-4 py-2 text-xs text-muted-foreground">{readingNote}</p>}
            </div>
            {/* The top suggestion and the result count, announced politely (QA-20). */}
            <div className="sr-only" role="status" aria-live="polite" data-testid="palette-announcement">{announcement}</div>
            {!sheet && resultsList}
            <p className="hidden border-t px-4 py-2 text-[11px] text-muted-foreground sm:block coarse:hidden">
              ↑ ↓ to move · Enter to choose · Esc to close · ? for shortcuts
            </p>
            <p className="hidden border-t px-4 py-2 text-xs text-muted-foreground coarse:block" data-testid="palette-touch-footer">
              Tap a result to choose it. Nothing is saved until you confirm.
            </p>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function VoiceWave() {
  return (
    <span aria-hidden className="flex h-4 items-center gap-0.5">
      {[0, 1, 2, 3].map((bar) => (
        <span
          key={bar}
          className="w-0.5 animate-pulse rounded-full bg-current"
          style={{ height: `${[8, 14, 10, 6][bar]}px`, animationDelay: `${bar * 120}ms` }}
        />
      ))}
    </span>
  );
}

function QuickAddPreview({
  intent,
  indexLoading,
  failedSections,
  onRetryIndex,
  self,
  members,
  rooms,
  vehicles,
  assets,
  fromAi,
  saving,
  message,
  status,
  notice,
  context,
  confirmLabel = 'Confirm',
  onBack,
  onConfirm,
  onEdit,
  products,
  aliases,
}: {
  /** The list's items and the pantry (SH3-4): entries that only resemble a needed item are asked about here. */
  products?: readonly ProductCandidate[];
  /** The household's product aliases (SH3-4), passed to the matcher with `products`. */
  aliases?: readonly HouseholdAlias[];
  /** The member edited the suggestion in place (split, join or remove items: QA-19). */
  onEdit?: (intent: QuickAddIntent) => void;
  /** Context shown before saving (the feeding's "Last fed 10 min ago by Sam (wet)"). */
  context?: string | null;
  intent: QuickAddIntent;
  /** The palette index is still loading: no choice can be trusted yet. */
  indexLoading: boolean;
  /** Index sections whose read failed (never treated as empty). */
  failedSections: readonly IndexSection[];
  /** Reads the index again. */
  onRetryIndex: () => void;
  self: QuickAddMember | null;
  members: QuickAddMember[];
  rooms: QuickAddRoom[];
  vehicles: QuickAddVehicle[];
  assets: QuickAddAsset[];
  /** The suggestion came from the AI reader: say so, and ask for a check. */
  fromAi: boolean;
  saving: boolean;
  /** Inline note after a partial save: which entries are left to retry. */
  message?: string | null;
  /** Entries saved but not confirmed yet ("Still sending…"); Confirm waits for them. */
  status?: string | null;
  /** A question to answer with Confirm (the feed operation's "Feed again?"). */
  notice?: string | null;
  confirmLabel?: string;
  onBack: () => void;
  onConfirm: (choices: PreviewChoices) => void;
}) {
  // A name that fits several members ("for Sam" with two Sams) is left for the member to pick.
  const ambiguous = intent.kind === 'chore' && Boolean(intent.assigneeQuery) && !intent.assignee && members.length > 1;
  const resolved = intent.kind === 'chore' && !ambiguous ? resolveChoreAssignee(intent.assignee, members, self) : { assignee: null, restricted: false };
  const [assigneeUid, setAssigneeUid] = useState(resolved.assignee?.uid ?? '');
  const [roomId, setRoomId] = useState(intent.kind === 'chore' ? intent.room?.id ?? 'general' : 'general');
  // Until the member picks one, the target follows the loaded records (the named
  // vehicle or asset, else the only vehicle for a reading), never a snapshot taken
  // before they arrived.
  const [pickedTarget, setTargetKey] = useState<string | null>(null);
  const fallbackTarget = defaultMaintenanceTarget(intent, vehicles);
  const targetKey = pickedTarget ?? (fallbackTarget ? `${fallbackTarget.kind}:${fallbackTarget.kind === 'vehicle' ? fallbackTarget.vehicle.id : fallbackTarget.asset.id}` : '');
  const assignee = members.find((member) => member.uid === assigneeUid) ?? (self?.uid === assigneeUid ? self : null);
  const room = rooms.find((candidate) => candidate.id === roomId) ?? null;
  const target: MaintenanceTarget | null = (() => {
    const [kind, id] = targetKey.split(':');
    if (kind === 'vehicle') {
      const vehicle = vehicles.find((candidate) => candidate.id === id);
      return vehicle ? { kind: 'vehicle', vehicle } : null;
    }
    if (kind === 'asset') {
      const asset = assets.find((candidate) => candidate.id === id);
      return asset ? { kind: 'asset', asset } : null;
    }
    return null;
  })();
  // A mileage belongs to a vehicle: with vehicles to choose from, pick one first.
  const needsVehicle = !indexLoading && intent.kind === 'maintenance' && intent.mileage !== null && vehicles.length > 0 && target?.kind !== 'vehicle';
  // Product matching (SH3-4): entries that only resemble a needed item wait for an answer.
  // Offline nothing merges, so nothing is asked.
  const shoppingItems = intent.kind === 'shopping' ? intent.items : [];
  const choices = products && onEdit && !isBrowserOffline() ? choicesToAsk(shoppingItems, products, { aliases }) : [];
  const answerChoice = (index: number, mergeTargetId: string | null) => {
    if (intent.kind !== 'shopping' || !onEdit) return;
    onEdit({ ...intent, items: intent.items.map((item, at) => (at === index ? { ...item, mergeTargetId } : item)) });
  };
  const answered = products ? shoppingItems.flatMap((item) => {
    if (item.mergeTargetId === null) return [`${item.name} is added as a new item.`];
    if (!item.mergeTargetId) return [];
    const candidate = products.find((entry) => entry.source === 'shopping' && entry.id === item.mergeTargetId);
    return candidate ? [`Increase quantity: ${mergePreview(candidate, item.quantity)}`] : [];
  }) : [];
  const blocker = quickAddConfirmBlocker({ intent, indexLoading, vehicleCount: vehicles.length, chosenTarget: target, chosenAssignee: assignee, failedSections })
    ?? (choices.length > 0 ? 'Choose Increase quantity or Add as a new item first.' : null);
  const indexFailed = !indexLoading && failedSectionsFor(intent, failedSections).length > 0;
  const shown: QuickAddIntent = intent.kind === 'chore'
    ? { ...intent, assignee: assignee ?? resolved.assignee, room }
    : intent.kind === 'maintenance' ? { ...intent, target } : intent;
  const description = describeIntent(shown, self);
  const note = intent.kind === 'maintenance' ? mileageNote(intent.mileage, target) : null;
  const confirmRef = useRef<HTMLButtonElement>(null);
  const summaryId = useId();
  const firstFieldRef = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    // The vehicle comes first when it must be chosen; otherwise Confirm has focus.
    if (needsVehicle) firstFieldRef.current?.focus();
    else confirmRef.current?.focus();
    // Only on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const fieldClass = 'h-10 w-full rounded-md border border-input bg-background px-3 text-sm';

  return (
    <div className="p-4" data-testid="quick-add-preview">
      <p className="text-xs font-medium text-muted-foreground">Check before saving</p>
      <div id={summaryId} className="mt-2 rounded-lg border bg-muted/40 p-3">
        <p className="font-medium">{description.title}</p>
        <p className="text-sm text-muted-foreground">{description.detail}</p>
      </div>
      {intent.kind === 'shopping' && onEdit && !saving && (intent.items.length > 1 || intent.items.some(canSplitChip)) && (
        <div className="mt-2" data-testid="quick-add-chips">
          <p className="mb-1 text-xs text-muted-foreground">Not quite right? Split, join or remove items.</p>
          <ul className="flex flex-wrap gap-2" aria-label="Items">
            {intent.items.map((item, at) => (
              <li key={`${item.name}-${at}`} className="flex items-center gap-1 rounded-full border bg-background py-0.5 pl-3 pr-1 text-sm">
                <span>{item.quantity > 1 ? `${item.quantity} × ${item.name}` : item.name}</span>
                {canSplitChip(item) && (
                  <Button type="button" variant="ghost" size="sm" className="touch-target h-7 px-2 text-xs" onClick={() => onEdit({ ...intent, items: splitChip(intent.items, at) })} aria-label={`Split ${item.name}`}>
                    Split
                  </Button>
                )}
                {intent.items.length > 1 && (
                  <Button type="button" variant="ghost" size="icon" className="touch-target h-7 w-7" onClick={() => onEdit({ ...intent, items: removeChip(intent.items, at) })} aria-label={`Remove ${item.name}`}>
                    <X aria-hidden className="h-3.5 w-3.5" />
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {intent.items.length > 1 && (
            <Button type="button" variant="link" size="sm" className="touch-target mt-1 h-auto px-0 text-xs" onClick={() => onEdit({ ...intent, items: joinChips(intent.items) })}>
              Make it one item
            </Button>
          )}
        </div>
      )}
      {choices.length > 0 && !saving && (
        <div className="mt-2 space-y-2" role="group" aria-label="Already on the list" data-testid="quick-add-choices">
          {choices.map((choice, at) => (
            <ProductChoice
              key={choice.index}
              entryName={choice.entry.name}
              quantity={choice.entry.quantity}
              suggestion={choice.suggestion}
              focusQuestion={at === 0}
              onIncrease={() => answerChoice(choice.index, choice.suggestion.match.candidate.id)}
              onAddNew={() => answerChoice(choice.index, null)}
            />
          ))}
        </div>
      )}
      {answered.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-sm text-muted-foreground" data-testid="quick-add-merges">
          {answered.map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
      {intent.kind === 'feeding' && intent.alsoPets && intent.alsoPets.length > 0 && (
        <p className="mt-2 text-sm text-muted-foreground" data-testid="quick-add-also-pets">
          This logs {intent.pet.name} only. Log {intent.alsoPets.map((pet) => pet.name).join(' and ')} next, one at a time.
        </p>
      )}
      {intent.kind === 'chore' && intent.repeatNote && (
        <p className="mt-2 text-sm text-muted-foreground" data-testid="quick-add-repeat-note">{intent.repeatNote}</p>
      )}
      {fromAi && (
        <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="quick-add-ai-marker">
          <Sparkles aria-hidden className="h-3 w-3" />
          Read by AI. Check the details before you confirm.
        </p>
      )}
      {resolved.restricted && (
        <p className="mt-3 text-sm text-muted-foreground" data-testid="quick-add-assignee-restricted">
          You can only assign chores to yourself, so this one will be yours.
        </p>
      )}
      {intent.kind === 'chore' && members.length > 1 && (
        <label className="mt-3 block text-sm">
          <span className="mb-1 block text-muted-foreground">Assign to</span>
          <select value={assigneeUid} onChange={(event) => setAssigneeUid(event.target.value)} className={fieldClass} aria-invalid={(ambiguous && !assignee) || undefined}>
            {assigneeUid === '' && <option value="" disabled>Choose who</option>}
            {members.map((member) => (
              <option key={member.uid} value={member.uid}>{member.name}</option>
            ))}
          </select>
        </label>
      )}
      {intent.kind === 'chore' && rooms.length > 0 && (
        <label className="mt-3 block text-sm">
          <span className="mb-1 block text-muted-foreground">Room</span>
          <select value={roomId} onChange={(event) => setRoomId(event.target.value)} className={fieldClass}>
            <option value="general">Around the house</option>
            {rooms.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
            ))}
          </select>
        </label>
      )}
      {intent.kind === 'maintenance' && (vehicles.length > 0 || (intent.mileage === null && assets.length > 0)) && (
        <label className="mt-3 block text-sm">
          <span className="mb-1 block text-muted-foreground">{intent.mileage !== null ? 'Vehicle' : 'For'}</span>
          <select ref={firstFieldRef} value={targetKey} onChange={(event) => setTargetKey(event.target.value)} className={fieldClass} aria-invalid={needsVehicle || undefined}>
            {intent.mileage !== null ? <option value="" disabled>Choose a vehicle</option> : <option value="">General (no vehicle or asset)</option>}
            {vehicles.map((vehicle) => (
              <option key={vehicle.id} value={`vehicle:${vehicle.id}`}>{vehicle.name}</option>
            ))}
            {intent.mileage === null && assets.map((asset) => (
              <option key={asset.id} value={`asset:${asset.id}`}>{asset.name}</option>
            ))}
          </select>
        </label>
      )}
      {blocker && (
        <p role="status" className={cn('mt-3 text-sm', indexFailed ? 'text-destructive' : 'text-muted-foreground')} data-testid="quick-add-blocker">{blocker}</p>
      )}
      {indexFailed && (
        <Button type="button" variant="outline" size="sm" className="mt-2" onClick={onRetryIndex} data-testid="quick-add-retry-index">
          Try again
        </Button>
      )}
      {!indexLoading && !indexFailed && intent.kind === 'maintenance' && intent.mileage !== null && vehicles.length === 0 && (
        <p className="mt-3 text-sm text-muted-foreground">No vehicles yet, so this is a general log with the reading in its notes.</p>
      )}
      {note && <p className="mt-3 text-sm text-warning" data-testid="quick-add-mileage-note">{note}</p>}
      {status && <p role="status" className="mt-3 text-sm text-muted-foreground" data-testid="quick-add-unconfirmed">{status}</p>}
      {message && <p role="alert" className="mt-3 text-sm text-destructive" data-testid="quick-add-retry">{message}</p>}
      {intent.kind === 'feeding' && (
        <p className="mt-3 text-sm text-muted-foreground" data-testid="quick-add-last-fed">{context ?? 'Checking the last feeding…'}</p>
      )}
      {notice && <p role="alert" className="mt-3 text-sm text-foreground" data-testid="quick-add-feed-again">{notice}</p>}
      <div className="mt-4 flex justify-between gap-2">
        <Button type="button" variant="ghost" onClick={onBack} disabled={saving}>
          <ArrowLeft aria-hidden className="mr-2 h-4 w-4" />
          Back
        </Button>
        <Button
          ref={confirmRef}
          type="button"
          onClick={() => onConfirm({ assignee, room, target })}
          disabled={saving || blocker !== null}
          // Confirm says what it confirms (QA-20).
          aria-describedby={summaryId}
          data-testid="quick-add-confirm"
        >
          {saving && <Loader2 aria-hidden className="mr-2 h-4 w-4 animate-spin" />}
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}

/** The stacked preview for several things from one sentence (QA-25): one Confirm. */
function BatchPreview({
  intents, notes, restricted, self, vehicleCount, indexLoading, failedSections, householdId, timeZone, status, saving, onRetryIndex, onRemove, onBack, onConfirm,
}: {
  /** A named assignee was replaced by the viewer (no chores.assign). */
  restricted: boolean;
  intents: QuickAddIntent[];
  /** Why entries were kept or skipped after the last Confirm. */
  notes: string[];
  self: QuickAddMember | null;
  vehicleCount: number;
  indexLoading: boolean;
  /** Index sections whose read failed: entries that need them cannot be saved. */
  failedSections: readonly IndexSection[];
  householdId: string | null;
  timeZone: string | null;
  /** "Still sending…" while stacked shopping entries settle. */
  status: string | null;
  saving: boolean;
  onRetryIndex: () => void;
  onRemove: (index: number) => void;
  onBack: () => void;
  onConfirm: () => void;
}) {
  const blocker = batchBlocker(intents, { indexLoading, vehicleCount, failedSections });
  const indexFailed = !indexLoading && intents.some((intent) => failedSectionsFor(intent, failedSections).length > 0);
  const summaryId = useId();
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    confirmRef.current?.focus();
  }, []);
  // Each feeding's meal and last feeding, as the single preview shows them (PE-22h,
  // PE-23e): a pet with meal slots logs the slot's portion, so the stack says which.
  const fedPets = intents.flatMap((intent) => (intent.kind === 'feeding' ? [intent.pet] : []));
  const fedKey = fedPets.map((pet) => pet.id).join('|');
  const [fedLines, setFedLines] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!householdId || fedPets.length === 0) return;
    let active = true;
    for (const pet of fedPets) {
      feedingPreviewLine(householdId, pet.id, timeZone, pet.profile)
        .then((line) => { if (active) setFedLines((current) => ({ ...current, [pet.id]: line })); })
        .catch(() => { if (active) setFedLines((current) => ({ ...current, [pet.id]: 'Last feeding unavailable' })); });
    }
    return () => {
      active = false;
    };
    // fedKey stands for the pets being fed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [householdId, timeZone, fedKey]);
  return (
    <div className="p-4" data-testid="quick-add-batch">
      <p className="text-xs font-medium text-muted-foreground">Check before saving</p>
      {/* A long stack scrolls on its own; Back and Confirm stay in view below it. */}
      <div className="mt-2 max-h-[min(50vh,calc(var(--dialog-max-h,90vh)_-_var(--keyboard-inset,0px)_-_12rem))] overflow-y-auto overscroll-contain" data-testid="quick-add-batch-scroll">
        <ul id={summaryId} className="space-y-2" aria-label="To add">
          {intents.map((entry, at) => {
            const description = describeIntent(entry, self);
            const fedLine = entry.kind === 'feeding' ? fedLines[entry.pet.id] : undefined;
            return (
              <li key={`${entry.kind}-${at}`} className="flex items-start gap-2 rounded-lg border bg-muted/40 p-3">
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{description.title}</span>
                  <span className="block text-sm text-muted-foreground">{description.detail}</span>
                  {entry.kind === 'feeding' && (
                    <span className="block text-sm text-muted-foreground" data-testid="quick-add-batch-last-fed">{fedLine ?? 'Checking the last feeding…'}</span>
                  )}
                </span>
                {intents.length > 1 && (
                  <Button type="button" variant="ghost" size="icon" className="touch-target h-8 w-8 shrink-0" onClick={() => onRemove(at)} disabled={saving} aria-label={`Remove ${description.title}`}>
                    <X aria-hidden className="h-4 w-4" />
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
        {restricted && (
          <p className="mt-3 text-sm text-muted-foreground" data-testid="quick-add-assignee-restricted">
            You can only assign chores to yourself, so those chores will be yours.
          </p>
        )}
        {notes.filter(Boolean).length > 0 && (
          <ul role="alert" className="mt-3 space-y-1 text-sm text-destructive" data-testid="quick-add-batch-notes">
            {notes.filter(Boolean).map((note) => <li key={note}>{note}</li>)}
          </ul>
        )}
      </div>
      {status && <p role="status" className="mt-3 flex items-center gap-2 text-sm text-muted-foreground" data-testid="quick-add-batch-status"><Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" />{status}</p>}
      {blocker && (
        <div className="mt-3">
          <p role="status" className="text-sm text-muted-foreground" data-testid="quick-add-blocker">{blocker}</p>
          {indexFailed && (
            <Button type="button" variant="outline" size="sm" className="mt-2" onClick={onRetryIndex} data-testid="quick-add-retry-index">
              Try again
            </Button>
          )}
        </div>
      )}
      <div className="mt-4 flex justify-between gap-2">
        <Button type="button" variant="ghost" onClick={onBack} disabled={saving}>
          <ArrowLeft aria-hidden className="mr-2 h-4 w-4" />
          Back
        </Button>
        <Button ref={confirmRef} type="button" onClick={onConfirm} disabled={saving || blocker !== null || intents.length === 0} aria-describedby={summaryId} data-testid="quick-add-confirm">
          {saving && <Loader2 aria-hidden className="mr-2 h-4 w-4 animate-spin" />}
          {intents.length > 1 ? `Confirm all ${intents.length}` : 'Confirm'}
        </Button>
      </div>
    </div>
  );
}
