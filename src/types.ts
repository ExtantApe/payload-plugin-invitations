import type { CollectionConfig, Field, PayloadRequest } from 'payload'

/** One kind of thing an invitation can offer. */
export type OfferKind = {
  /** Stored on the invitation, for example `member` or `captain`. */
  value: string
  /** What the person reads on the offer page. */
  label: string
  /** The collections the target may come from. With this set, every offer of this kind needs a target. */
  relationTo?: string[]
}

/** An invitation as the host's functions see it. It never carries a hash. */
export type Invitation = {
  id: string | number
  delivery: 'email'
  email: string
  name?: string | null
  note?: string | null
  offers: { kind: string; label?: string | null; target?: { relationTo: string; value: string | number } | null }[]
  status: 'pending' | 'answered' | 'withdrawn' | 'expired'
  expires: string
  invitedBy?: string | number | { id: string | number } | null
  [key: string]: unknown
}

export type InvitationOffer = Invitation['offers'][number]

export type InvitationEventType = 'created' | 'sent' | 'sendFailed' | 'withdrawn' | 'answered' | 'offerAccepted' | 'offerDeclined' | 'offerRefused' | 'limitHit'

/** What `onEvent` receives. It never carries a token, a hash or free text. */
export type InvitationEvent = {
  type: InvitationEventType
  invitation: string | number | null
  /** The signed-in account that did it, if any. */
  actor: string | number | null
  at: Date
  /** The offer kind, for the per-offer events. */
  offer?: string
  /** A short code such as `grant-threw`, never free text. */
  reason?: string
  /** For `limitHit`: which limit. */
  limit?: LimitName
  /** The request, which carries the transaction when the host opened one. */
  req: PayloadRequest
}

export type LimitName = 'link' | 'send'

export type LimitRule = { max?: number; seconds?: number }

export type Account = { id: string | number; [key: string]: unknown }

export type InvitationsOptions = {
  /** Turns the plugin on. Off keeps the collection and refuses every send and answer. Default true. */
  enabled?: boolean
  /** The collection's slug. Default `invitations`. */
  slug?: string
  /** Your auth collection. Default `admin.user`, else `users`. */
  usersSlug?: string
  /** The kinds of thing an invitation can offer. */
  offers: OfferKind[]
  /** Who may send this invitation. Only an exact `true` passes. With no function, nobody can. */
  canInvite?: (args: { req: PayloadRequest; data: Record<string, unknown> }) => boolean | Promise<boolean>
  /** Who may read and withdraw it. Only an exact `true` passes. With no function, nobody can. */
  canManage?: (args: { req: PayloadRequest; doc: Invitation }) => boolean | Promise<boolean>
  /** Who may delete a record. Only an exact `true` passes. Default: nobody. */
  canDelete?: (args: { req: PayloadRequest; doc: Invitation }) => boolean | Promise<boolean>
  /**
   * Whether the account may take these offers. Return `true` to allow. Return a string to refuse with that reason, shown to the
   * person before anything is spent. Anything else refuses. With no function, every account may try, and `grant` decides.
   */
  canAccept?: (args: { req: PayloadRequest; invitation: Invitation; offers: InvitationOffer[]; user: Account }) => unknown
  /** Gives one accepted offer to the account. Throwing refuses that offer and the others carry on. */
  grant: (args: { req: PayloadRequest; invitation: Invitation; offer: InvitationOffer; user: Account }) => void | Promise<void>
  /** Emails the link. Called once, after the save. */
  send: (args: { req: PayloadRequest; invitation: Invitation; url: string }) => void | Promise<void>
  /** The page where the person opens the invitation. A string gets `?token=<token>` added. A function builds the whole address. */
  linkUrl: string | ((token: string) => string)
  /** Receives every step, for your audit log. Its failures are logged and change nothing. */
  onEvent?: (event: InvitationEvent) => void | Promise<void>
  /** How long an emailed link lasts. Default 7. */
  linkDays?: number
  /** Names the sender on the offer page, for example from their profile. */
  senderLabel?: (user: Record<string, unknown>) => string | undefined
  /** Returns true when the session is read-only, such as an administrator viewing the site as someone else. Every write is refused then. */
  isReadOnly?: (req: PayloadRequest) => boolean
  limits?: {
    /** Looking up or answering a link, per network address. Default 10 an hour. */
    link?: LimitRule
    /** Invitations sent, per sender. Default 50 an hour. */
    send?: LimitRule
    /** Your own limiter. Only an exact `true` lets the try through. With it set, the plugin stores no counters. */
    allow?: (name: LimitName, key: string) => boolean | Promise<boolean>
    /** The caller's network address. Default: the first `x-forwarded-for` entry, else `x-real-ip`. */
    addressOf?: (req: PayloadRequest) => string | undefined
  }
  /** The key for hashing tokens. Default: Payload's own secret. Changing it ends every waiting link. */
  secret?: string
  overrides?: {
    labels?: CollectionConfig['labels']
    group?: string
    /** Extra fields. The sender may fill them at create. After that they are locked like the rest. */
    fields?: Field[]
  }
}

export type Resolved = {
  slug: string
  limitsSlug: string
  usersSlug: string
  options: InvitationsOptions
  linkSeconds: number
  builtInLimits: boolean
}
