'use client';

import * as React from 'react';
import { Lock } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { permissionDescriptions, permissionGroups, permissionLabels } from '@/lib/permissions';
import type { HouseholdPermission } from '@/lib/types';
import { cn } from '@/lib/utils';

export type PermissionListEditing = {
  onToggle: (permission: HouseholdPermission) => void;
  /** Permissions that cannot change, with the reason shown under the row. */
  locked?: Partial<Record<HouseholdPermission, string>>;
  /** Permissions changed since the last save (marked until saved or discarded). */
  unsaved?: ReadonlySet<HouseholdPermission>;
  disabled?: boolean;
};

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-');
const onOff = (value: boolean) => (value ? 'on' : 'off');

/**
 * The permission matrix for phones (audit 3 HO3-1 to HO3-3): one person or one role
 * at a time, permissions grouped by module, one row each. A row says what the role
 * gives by default, whether this person differs from it, and the result; a switch at
 * the right edge changes it when it can be changed, otherwise the row says why not.
 * A switch only edits the draft: nothing is stored until Save (the server applies the
 * same policy again).
 */
export function PermissionList({
  subject,
  roleName,
  defaults,
  values,
  editing,
  role = false,
  className,
}: {
  /** Whose permissions these are: a member's name, or a role. */
  subject: string;
  /** The role the defaults come from, in lower case for sentences ("member"). */
  roleName: string;
  defaults: Record<HouseholdPermission, boolean>;
  /** Effective permissions (the draft, while editing). */
  values: Record<HouseholdPermission, boolean>;
  editing?: PermissionListEditing;
  /** A role's own presets: no default to compare with. */
  role?: boolean;
  className?: string;
}) {
  const isRole = role;
  const idBase = React.useId().replace(/:/g, '');
  return (
    <div className={cn('space-y-5', className)} data-permission-list>
      {permissionGroups.map((group) => (
        <section key={group.title} aria-labelledby={`${idBase}-${slug(group.title)}`} className="space-y-1">
          <h3 id={`${idBase}-${slug(group.title)}`} className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {group.title}
          </h3>
          <ul className="divide-y divide-border-subtle rounded-lg border">
            {group.permissions.map((permission) => {
              const value = Boolean(values[permission]);
              const fallback = Boolean(defaults[permission]);
              const custom = !isRole && value !== fallback;
              const locked = editing?.locked?.[permission];
              const unsaved = editing?.unsaved?.has(permission) ?? false;
              const label = permissionLabels[permission];
              const id = `${idBase}-${slug(permission)}`;
              const why = locked
                ? locked
                : isRole
                  ? null
                  : custom
                    ? `${value ? 'Allowed' : 'Not allowed'} for ${subject}, unlike the ${roleName} default.`
                    : `${value ? 'Allowed' : 'Not allowed'} by the ${roleName} role.`;
              return (
                <li
                  key={permission}
                  className={cn('flex items-start gap-3 px-3 py-2.5', unsaved && 'bg-warning/10')}
                  data-permission-row={permission}
                  data-unsaved={unsaved || undefined}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="text-sm font-medium [overflow-wrap:anywhere]" id={`${id}-label`}>
                      {label}
                      {unsaved && <span className="ml-2 rounded bg-warning/20 px-1.5 py-0.5 text-[0.7rem] font-semibold text-foreground">Unsaved</span>}
                      {!unsaved && custom && <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-[0.7rem] font-semibold text-muted-foreground">Custom</span>}
                    </p>
                    <p className="text-xs leading-snug text-muted-foreground" id={`${id}-desc`}>{permissionDescriptions[permission]}</p>
                    {!isRole && <p className="text-xs text-muted-foreground">Default: {onOff(fallback)}</p>}
                    {why && (
                      <p className="flex items-start gap-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                        {locked && <Lock aria-hidden className="mt-0.5 h-3 w-3 shrink-0" />}
                        <span>{why}</span>
                      </p>
                    )}
                  </div>
                  <div className="flex min-h-[var(--target-min)] shrink-0 items-center">
                    {editing && !locked ? (
                      <Switch
                        checked={value}
                        onCheckedChange={() => editing.onToggle(permission)}
                        disabled={editing.disabled}
                        aria-label={`${label} for ${subject}`}
                        aria-describedby={`${id}-desc`}
                      />
                    ) : (
                      <span className={cn('text-xs font-semibold', value ? 'text-foreground' : 'text-muted-foreground')}>
                        {locked && <span className="sr-only">{label} for {subject}: </span>}
                        {value ? 'On' : 'Off'}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
