import { useCallback, useEffect, useState } from 'react';

import { GUEST_DELETED_PATH, deleteGuestProfile } from '@/features/account/accountDeletion';
import {
    DEFAULT_LINK_EXPIRY,
    DEFAULT_LINK_ROLE,
    LINK_EXPIRY_CHOICES,
    createShareLink,
    isLinkExpired,
    leaveDocument,
    linkExpiryLabel,
    listDocumentMembers,
    listShareLinks,
    memberLabel,
    removeMember,
    revokeShareLink,
    setMemberRole,
    shareUrlFor,
    type LinkExpiry,
} from '@/features/share/shareService';
import type { DocumentMemberListing, MemberRole, ShareLinkRow, ShareRole } from '@/types/database';
import { features } from '@/lib/features';
import { useFlash } from '@/lib/useFlash';
import { LinkUrl } from '@/features/share/LinkUrl';
import { OwnerSharingV2 } from '@/features/share/owner/OwnerSharingV2';
import { Badge } from '@/ui/Badge';
import { Button } from '@/ui/Button';
import { ConfirmDialog } from '@/ui/ConfirmDialog';
import { Dialog } from '@/ui/Dialog';
import { ErrorText } from '@/ui/ErrorText';
import { LoadingText } from '@/ui/Loading';
import { SwapLabel } from '@/ui/SwapLabel';
import { Segmented, type SegmentedOption } from '@/ui/Segmented';
import { fieldClassName, fieldLabelClassName } from '@/ui/classNames';
import { CheckIcon, LinkIcon } from '@/ui/icons';

export interface ShareDialogProps {
    docId: string;
    userId: string;
    /** The caller's role on the score: the owner manages, everyone else sees who is here and can leave. */
    role: MemberRole;
    /** False for a roster student, whose scores are their teacher's to withdraw. */
    canLeave?: boolean;
    /** A share-link guest (anonymous account), who may also delete their guest profile here. */
    isGuest?: boolean;
    /** Share v2: signed-out people watching through the view link right now (the owner's count). */
    linkViewers?: number;
    onClose: () => void;
    /** Owner: people lost access, which may withdraw assignments. Fires even after the dialog has closed. */
    onMembersRemoved?: () => void;
    /** The caller left the score; local caches are the parent's to purge once the viewer is down. */
    onLeft?: () => void;
    /** The guest profile is gone. Defaults to a full page load of the farewell page; tests replace it. */
    onGuestDeleted?: () => void;
}

/** Full page load: nothing of the deleted guest may survive in memory (see DeleteAccountSection). */
const leaveForGuestDeletedPage = () => window.location.replace(GUEST_DELETED_PATH);

const ROLE_LABEL: Record<ShareRole, string> = { editor: 'Can edit', viewer: 'View only' };

const LINK_ROLE_OPTIONS = [
    { value: 'viewer', label: ROLE_LABEL.viewer },
    { value: 'editor', label: ROLE_LABEL.editor },
] as const satisfies readonly SegmentedOption<ShareRole>[];

const RULED_ROW = 'flex flex-wrap items-center gap-x-3 gap-y-2.5 border-t border-hairline py-2.5 last:border-b';

const errorText = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

/**
 * Sharing for one score. The owner creates, copies and revokes links and
 * manages who has access; a member sees what they can do (and, as an editor,
 * who else is here) and can leave.
 */
export const ShareDialog = ({
    docId,
    userId,
    role,
    canLeave = true,
    isGuest = false,
    linkViewers = 0,
    onClose,
    onMembersRemoved,
    onLeft,
    onGuestDeleted = leaveForGuestDeletedPage,
}: ShareDialogProps) => (
    <Dialog label={role === 'owner' ? 'Share this score' : 'Sharing'} onClose={onClose} maxWidth={500}>
        {role === 'owner' ? (
            features.shareV2 ? (
                <OwnerSharingV2
                    docId={docId}
                    userId={userId}
                    linkViewers={linkViewers}
                    onMembersRemoved={onMembersRemoved}
                />
            ) : (
                <OwnerSharing docId={docId} userId={userId} onMembersRemoved={onMembersRemoved} />
            )
        ) : (
            <MemberSharing
                docId={docId}
                userId={userId}
                role={role}
                canLeave={canLeave}
                isGuest={isGuest}
                onLeft={onLeft}
                onGuestDeleted={onGuestDeleted}
            />
        )}
    </Dialog>
);

// ---------------------------------------------------------------------------
// Owner

const OwnerSharing = ({
    docId,
    userId,
    onMembersRemoved,
}: {
    docId: string;
    userId: string;
    onMembersRemoved?: () => void;
}) => {
    const [links, setLinks] = useState<ShareLinkRow[] | null>(null);
    const [members, setMembers] = useState<DocumentMemberListing[] | null>(null);
    const [linkRole, setLinkRole] = useState<ShareRole>(DEFAULT_LINK_ROLE);
    const [expiry, setExpiry] = useState<LinkExpiry>(DEFAULT_LINK_EXPIRY);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [copiedToken, flashCopied] = useFlash<string>(1500);
    const [linksError, setLinksError] = useState<string | null>(null);
    const [membersError, setMembersError] = useState<string | null>(null);
    const [revokeTarget, setRevokeTarget] = useState<ShareLinkRow | null>(null);
    const [removeTarget, setRemoveTarget] = useState<DocumentMemberListing | null>(null);
    /** After a downgrade whose edit link still works: what to tell the owner, and the link to offer revoking. */
    const [demotionNotice, setDemotionNotice] = useState<{ text: string; token: string } | null>(null);

    /**
     * Links and people load independently and never throw: one failing (a
     * blip, or a frontend that reached users before its migration) must not
     * hide the other — an owner who cannot see their links cannot revoke
     * them. A failed reload keeps the last good list and says it may be stale.
     */
    const applyLoaded = useCallback(
        ([linksResult, membersResult]: [
            PromiseSettledResult<ShareLinkRow[]>,
            PromiseSettledResult<DocumentMemberListing[]>,
        ]) => {
            if (linksResult.status === 'fulfilled') {
                setLinks(linksResult.value);
                setLinksError(null);
            } else {
                setLinksError(errorText(linksResult.reason, 'Could not load links.'));
            }
            if (membersResult.status === 'fulfilled') {
                setMembers(membersResult.value);
                setMembersError(null);
            } else {
                setMembersError(errorText(membersResult.reason, 'Could not load collaborators.'));
            }
        },
        [],
    );

    const fetchSharing = useCallback(
        () => Promise.allSettled([listShareLinks(docId), listDocumentMembers(docId)] as const),
        [docId],
    );

    /** Reload after a change. Never throws (see above). */
    const load = async () => applyLoaded(await fetchSharing());

    useEffect(() => {
        let current = true;
        void fetchSharing().then((results) => {
            if (current) {
                applyLoaded(results);
            }
        });
        return () => {
            current = false;
        };
    }, [fetchSharing, applyLoaded]);

    const joinedVia = (token: string) => (members ?? []).filter((m) => m.joined_via_link === token);

    const copy = async (token: string) => {
        try {
            await navigator.clipboard.writeText(shareUrlFor(token));
            flashCopied(token);
        } catch {
            setError('Could not copy — long-press the link to copy it manually.');
        }
    };

    const create = async () => {
        setBusy(true);
        setError(null);
        try {
            const link = await createShareLink(docId, linkRole, userId, expiry);
            // Show and copy the link the server just made before anything
            // else: the reload below is only a refresh, and its failing must
            // not cost the owner the link they asked for.
            setLinks((prev) => [link, ...(prev ?? []).filter((l) => l.token !== link.token)]);
            await copy(link.token);
            await load();
        } catch (err) {
            setError(errorText(err, 'Could not create the link.'));
        } finally {
            setBusy(false);
        }
    };

    const changeRole = async (member: DocumentMemberListing, next: ShareRole) => {
        setError(null);
        setDemotionNotice(null);
        const previous = member.role;
        setMembers((prev) => prev?.map((m) => (m.user_id === member.user_id ? { ...m, role: next } : m)) ?? prev);
        try {
            await setMemberRole(docId, member.user_id, next);
            // The server keeps this choice even if they open the edit link
            // again, but the link itself still lets anyone holding it edit —
            // them included, if they leave and come back through it.
            if (next === 'viewer' && previous === 'editor' && activeEditLink(member.joined_via_link)) {
                setDemotionNotice({
                    text: `${memberLabel(member)} can only view now, but the edit link they joined with still works: anyone who has it can still join as an editor. Revoke it if it should stop.`,
                    token: member.joined_via_link as string,
                });
            }
        } catch (err) {
            setMembers(
                (prev) => prev?.map((m) => (m.user_id === member.user_id ? { ...m, role: previous } : m)) ?? prev,
            );
            setError(errorText(err, 'Could not change their access.'));
        }
    };

    const confirmRemove = async () => {
        if (!removeTarget) {
            return;
        }
        const target = removeTarget;
        setBusy(true);
        setError(null);
        try {
            await removeMember(docId, target.user_id);
            onMembersRemoved?.();
            setMembers((prev) => prev?.filter((m) => m.user_id !== target.user_id) ?? prev);
        } catch (err) {
            setError(errorText(err, 'Could not remove them.'));
        } finally {
            setBusy(false);
            setRemoveTarget(null);
        }
    };

    const confirmRevoke = async (removeMembers: boolean) => {
        if (!revokeTarget) {
            return;
        }
        const target = revokeTarget;
        setBusy(true);
        setError(null);
        try {
            await revokeShareLink(target.token, { removeMembers });
            if (removeMembers) {
                onMembersRemoved?.();
            }
            setDemotionNotice((prev) => (prev?.token === target.token ? null : prev));
            await load();
        } catch (err) {
            setError(errorText(err, 'Could not revoke the link.'));
        } finally {
            setBusy(false);
            setRevokeTarget(null);
        }
    };

    const activeLink = (token: string | null) =>
        token !== null && (links ?? []).some((l) => l.token === token && !isLinkExpired(l));
    const activeEditLink = (token: string | null) =>
        token !== null && (links ?? []).some((l) => l.token === token && l.role === 'editor' && !isLinkExpired(l));

    return (
        <>
            <div className="mt-1 flex flex-wrap items-center gap-3">
                <Segmented
                    label="Link access"
                    size="md"
                    value={linkRole}
                    options={LINK_ROLE_OPTIONS}
                    onChange={setLinkRole}
                />
                <label className="flex items-center gap-3 text-sm text-ink-muted">
                    Expires
                    <select
                        aria-label="Link expires after"
                        value={expiry}
                        onChange={(e) => setExpiry(e.target.value as LinkExpiry)}
                        className={fieldClassName('sm', 'h-11 shrink-0 py-0', { width: 'auto' })}
                    >
                        {LINK_EXPIRY_CHOICES.map((choice) => (
                            <option key={choice.value} value={choice.value}>
                                {choice.label}
                            </option>
                        ))}
                    </select>
                </label>
            </div>
            <Button disabled={busy} onClick={() => void create()} className="mt-3.5 w-full">
                <LinkIcon size={17} />
                <SwapLabel labels={{ idle: 'Create link & copy', busy: 'Working…' }} active={busy ? 'busy' : 'idle'} />
            </Button>

            {error ? <ErrorText className="mt-3">{error}</ErrorText> : null}

            <section className="mt-6">
                <h3 className={fieldLabelClassName}>Links</h3>
                {linksError ? <ErrorText className="mt-2">{linksError}</ErrorText> : null}
                {links === null ? (
                    linksError ? null : (
                        <LoadingText className="mt-2 text-sm">Loading…</LoadingText>
                    )
                ) : links.length === 0 ? (
                    <p className="mt-2.5 text-sm text-ink-muted">No links yet.</p>
                ) : (
                    <ul className="mt-2.5 space-y-2">
                        {links.map((link) => {
                            const expired = isLinkExpired(link);
                            const joined = joinedVia(link.token).length;
                            return (
                                <li key={link.token} className="rounded-[14px] border border-panel-line px-3.5 py-3">
                                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                                        <Badge tone={link.role === 'editor' ? 'ok' : 'neutral'}>
                                            {link.role === 'editor' ? 'edit' : 'view'}
                                        </Badge>
                                        <LinkUrl
                                            url={shareUrlFor(link.token)}
                                            className="flex-[1_1_96px] text-[13px] text-ink-soft"
                                        />
                                        <div className="flex shrink-0 gap-2">
                                            <Button
                                                variant="accentGhost"
                                                size="sm"
                                                disabled={expired}
                                                onClick={() => void copy(link.token)}
                                            >
                                                {/* Both labels share one grid cell, so the button keeps
                                                    the wider one's width and Revoke never shifts; Copied!
                                                    blurs and grows in as Copy blurs out (SwapLabel), and a
                                                    second tap mid-swap retargets rather than restarts. */}
                                                <SwapLabel
                                                    scale
                                                    labels={{
                                                        copy: 'Copy',
                                                        copied: (
                                                            <span className="inline-flex items-center gap-1">
                                                                <CheckIcon size={12} aria-hidden="true" />
                                                                Copied!
                                                            </span>
                                                        ),
                                                    }}
                                                    active={copiedToken === link.token ? 'copied' : 'copy'}
                                                />
                                            </Button>
                                            <Button
                                                variant="dangerGhost"
                                                size="sm"
                                                onClick={() => setRevokeTarget(link)}
                                            >
                                                Revoke
                                            </Button>
                                        </div>
                                    </div>
                                    <p className="mt-0.5 text-[13px] text-ink-muted">
                                        {expired ? <Badge tone="warn">Expired</Badge> : linkExpiryLabel(link)}
                                        {joined > 0 ? ` · ${joined} joined` : ''}
                                    </p>
                                </li>
                            );
                        })}
                    </ul>
                )}
            </section>

            <section className="mt-6">
                <h3 className={fieldLabelClassName}>People with access</h3>
                {membersError ? <ErrorText className="mt-2">{membersError}</ErrorText> : null}
                {members === null ? (
                    membersError ? null : (
                        <LoadingText className="mt-2 text-sm">Loading…</LoadingText>
                    )
                ) : (
                    <ul className="mt-2.5">
                        {members.map((member) => {
                            const label = memberLabel(member);
                            const isSelf = member.user_id === userId;
                            const detail =
                                member.email && member.email !== label
                                    ? member.email
                                    : member.is_assigned
                                      ? 'Assigned student'
                                      : member.is_anonymous
                                        ? 'Guest'
                                        : null;
                            return (
                                <li key={member.user_id} className={RULED_ROW}>
                                    <div className="min-w-0 flex-[1_1_140px]">
                                        <p className="truncate text-[15px] font-semibold text-ink">
                                            {label}
                                            {isSelf ? <span className="font-normal text-ink-muted"> (you)</span> : null}
                                        </p>
                                        {detail ? (
                                            <p className="truncate text-[13px] text-ink-muted">{detail}</p>
                                        ) : null}
                                    </div>
                                    {member.role === 'owner' ? (
                                        <Badge tone="accent">Owner</Badge>
                                    ) : (
                                        <>
                                            <select
                                                aria-label={`Access for ${label}`}
                                                value={member.role}
                                                disabled={busy}
                                                onChange={(e) => void changeRole(member, e.target.value as ShareRole)}
                                                className={fieldClassName('sm', 'h-11 shrink-0 py-0', {
                                                    width: 'auto',
                                                })}
                                            >
                                                <option value="editor">{ROLE_LABEL.editor}</option>
                                                <option value="viewer">{ROLE_LABEL.viewer}</option>
                                            </select>
                                            <Button
                                                variant="dangerGhost"
                                                size="sm"
                                                aria-label={`Remove ${label}`}
                                                disabled={busy}
                                                onClick={() => setRemoveTarget(member)}
                                            >
                                                Remove
                                            </Button>
                                        </>
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                )}
                {demotionNotice ? (
                    <div
                        role="status"
                        className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2"
                    >
                        <p className="min-w-0 flex-1 text-xs text-amber-900">{demotionNotice.text}</p>
                        <button
                            type="button"
                            onClick={() => {
                                const target = (links ?? []).find((l) => l.token === demotionNotice.token);
                                if (target) {
                                    setRevokeTarget(target);
                                }
                            }}
                            className="rounded px-2 py-1 text-xs text-danger transition-colors hover:bg-red-50"
                        >
                            Revoke that link…
                        </button>
                    </div>
                ) : null}
            </section>

            {revokeTarget ? (
                <RevokeLinkDialog
                    link={revokeTarget}
                    joined={joinedVia(revokeTarget.token)}
                    busy={busy}
                    onConfirm={(removeMembers) => void confirmRevoke(removeMembers)}
                    onCancel={() => setRevokeTarget(null)}
                />
            ) : null}
            {removeTarget ? (
                <ConfirmDialog
                    title={`Remove ${memberLabel(removeTarget)}?`}
                    body={[
                        'They lose access to this score on every device right away. Marks they made stay on the score.',
                        removeTarget.is_assigned ? 'This also withdraws the score from their assignments.' : '',
                        activeLink(removeTarget.joined_via_link)
                            ? 'The link they joined with still works — revoke it too if they should not come back.'
                            : '',
                    ]
                        .filter(Boolean)
                        .join(' ')}
                    confirmLabel="Remove"
                    danger
                    busy={busy}
                    onConfirm={() => void confirmRemove()}
                    onCancel={() => setRemoveTarget(null)}
                />
            ) : null}
        </>
    );
};

/**
 * Revoking stops new joins; the checkbox decides whether the people who
 * already joined through the link keep the score. It starts ticked: someone
 * revoking a link is usually taking access back, and leaving everyone it let
 * in is the surprising outcome.
 *
 * `joined` is the dialog's view of the member list, which can be stale (a
 * join since it loaded) or empty because it failed to load. With no checkbox
 * shown the owner has made no choice to keep anyone, so the conservative
 * default goes to the server: revoke_share_link removes by the server's own
 * provenance, which catches the late joiner the list never showed.
 */
const RevokeLinkDialog = ({
    link,
    joined,
    busy,
    onConfirm,
    onCancel,
}: {
    link: ShareLinkRow;
    joined: DocumentMemberListing[];
    busy: boolean;
    onConfirm: (removeMembers: boolean) => void;
    onCancel: () => void;
}) => {
    const [removeMembers, setRemoveMembers] = useState(true);
    const students = joined.filter((m) => m.is_assigned).length;
    return (
        <Dialog label="Revoke this link?" onClose={onCancel}>
            <p className="text-[15px] leading-relaxed text-ink-muted">
                Nobody new can join with this {link.role === 'editor' ? 'edit' : 'view'} link once it is revoked.
                {joined.length === 0 ? ' Anyone who has joined with it loses access too.' : ''}
            </p>
            {joined.length > 0 ? (
                <label className="mt-3 flex items-start gap-2 text-[15px] text-ink-soft">
                    <input
                        type="checkbox"
                        checked={removeMembers}
                        onChange={(e) => setRemoveMembers(e.target.checked)}
                        className="mt-0.5"
                    />
                    <span>
                        Also remove the {joined.length === 1 ? 'person' : `${joined.length} people`} who joined with it
                        {students > 0 ? ' (students keep the access their assignment gives them)' : ''}
                    </span>
                </label>
            ) : null}
            <div className="mt-5 flex justify-end gap-2">
                <Button variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
                    Cancel
                </Button>
                <Button
                    variant="danger"
                    size="sm"
                    onClick={() => onConfirm(joined.length === 0 ? true : removeMembers)}
                    disabled={busy}
                >
                    Revoke link
                </Button>
            </div>
        </Dialog>
    );
};

// ---------------------------------------------------------------------------
// Member

const MemberSharing = ({
    docId,
    userId,
    role,
    canLeave,
    isGuest,
    onLeft,
    onGuestDeleted,
}: {
    docId: string;
    userId: string;
    role: MemberRole;
    canLeave: boolean;
    isGuest: boolean;
    onLeft?: () => void;
    onGuestDeleted: () => void;
}) => {
    // Only editors may list collaborators (list_document_members refuses
    // viewers, who never saw names beyond presence).
    const canList = role === 'editor';
    const [members, setMembers] = useState<DocumentMemberListing[] | null>(null);
    const [confirming, setConfirming] = useState<'leave' | 'deleteGuest' | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        if (!canList) {
            return;
        }
        let cancelled = false;
        listDocumentMembers(docId)
            .then((rows) => {
                if (!cancelled) {
                    setMembers(rows);
                }
            })
            .catch((err: unknown) => {
                if (!cancelled) {
                    setError(errorText(err, 'Could not load collaborators.'));
                }
            });
        return () => {
            cancelled = true;
        };
    }, [docId, canList]);

    const leave = async () => {
        setBusy(true);
        setError(null);
        try {
            await leaveDocument(docId);
            setConfirming(null);
            onLeft?.();
        } catch (err) {
            setConfirming(null);
            setError(errorText(err, 'Could not leave this score.'));
        } finally {
            setBusy(false);
        }
    };

    const deleteGuest = async () => {
        setBusy(true);
        setError(null);
        try {
            await deleteGuestProfile();
        } catch (err) {
            setConfirming(null);
            setBusy(false);
            setError(errorText(err, 'Could not delete your guest profile. Please try again.'));
            return;
        }
        // Stays busy: the page is about to be replaced.
        onGuestDeleted();
    };

    return (
        <>
            <p className="text-[15px] text-ink-muted">
                This score was shared with you. You can {role === 'editor' ? 'view and mark it up' : 'view it'}.
            </p>

            {canList ? (
                <section className="mt-6">
                    <h3 className={fieldLabelClassName}>People with access</h3>
                    {members === null ? (
                        error ? null : (
                            <LoadingText className="mt-2 text-sm">Loading…</LoadingText>
                        )
                    ) : (
                        <ul className="mt-2.5">
                            {members.map((member) => (
                                <li key={member.user_id} className={RULED_ROW}>
                                    <p className="min-w-0 flex-1 truncate text-[15px] font-semibold text-ink">
                                        {memberLabel(member)}
                                        {member.user_id === userId ? (
                                            <span className="font-normal text-ink-muted"> (you)</span>
                                        ) : null}
                                    </p>
                                    <Badge tone={member.role === 'owner' ? 'accent' : 'neutral'}>
                                        {member.role === 'owner' ? 'Owner' : ROLE_LABEL[member.role]}
                                    </Badge>
                                </li>
                            ))}
                        </ul>
                    )}
                </section>
            ) : null}

            {error ? <ErrorText className="mt-3">{error}</ErrorText> : null}

            {canLeave || isGuest ? (
                <div className="mt-5 flex flex-wrap justify-end gap-2">
                    {isGuest ? (
                        <Button
                            variant="dangerGhost"
                            size="sm"
                            disabled={busy}
                            onClick={() => setConfirming('deleteGuest')}
                        >
                            Delete my guest profile
                        </Button>
                    ) : null}
                    {canLeave ? (
                        <Button variant="dangerGhost" size="sm" disabled={busy} onClick={() => setConfirming('leave')}>
                            Leave score
                        </Button>
                    ) : null}
                </div>
            ) : null}

            {confirming === 'leave' ? (
                <ConfirmDialog
                    title="Leave this score?"
                    body="It will be removed from your library and from this device. Marks you made stay on the score for everyone else. To come back you would need a new link from its owner."
                    confirmLabel="Leave"
                    danger
                    busy={busy}
                    onConfirm={() => void leave()}
                    onCancel={() => setConfirming(null)}
                />
            ) : null}
            {confirming === 'deleteGuest' ? (
                <ConfirmDialog
                    title="Delete your guest profile?"
                    body="You will be removed from every score shared with you as a guest, your guest name is deleted, and this device forgets you. Marks you made stay on the scores, no longer attributed to you. To come back you would need a new link. This cannot be undone."
                    confirmLabel={busy ? 'Deleting…' : 'Delete guest profile'}
                    danger
                    busy={busy}
                    onConfirm={() => void deleteGuest()}
                    onCancel={() => setConfirming(null)}
                />
            ) : null}
        </>
    );
};
