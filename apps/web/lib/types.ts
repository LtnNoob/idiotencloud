// Graph-Ressourcen (Ausschnitt nach Microsoft Graph, so wie die IdiotenCloud Graph sie liefert).

export interface DateTimeTimeZone { dateTime: string; timeZone: string }
export interface EmailAddress { name?: string; address: string }
export interface Recipient { emailAddress: EmailAddress }
export interface IdentitySet { user?: { id?: string | null; displayName?: string | null; email?: string | null } | null; group?: { id?: string; displayName?: string } | null }

export interface User {
  id: string;
  displayName: string;
  userPrincipalName?: string;
  mail?: string | null;
  givenName?: string | null;
  surname?: string | null;
  jobTitle?: string | null;
  department?: string | null;
  officeLocation?: string | null;
  companyName?: string | null;
  mobilePhone?: string | null;
  businessPhones?: string[];
  accountEnabled?: boolean;
  preferredLanguage?: string;
  onPremisesSamAccountName?: string;
  createdDateTime?: string;
}

export interface Group { id: string; displayName: string; description?: string | null; mail?: string | null; groupTypes?: string[]; securityEnabled?: boolean; mailEnabled?: boolean }

export interface Quota { total: number | null; used: number | null; remaining: number | null; deleted?: number; state?: string }
export interface Drive {
  id: string;
  name: string | null;
  description?: string | null;
  driveType: string;
  webUrl?: string | null;
  owner?: IdentitySet | null;
  quota?: Quota;
  lastModifiedDateTime?: string | null;
  "@idiotencloud.driveType"?: string | null;
  root?: { id: string };
}

export interface DriveItem {
  id: string;
  name: string;
  size?: number;
  createdDateTime?: string | null;
  lastModifiedDateTime?: string | null;
  eTag?: string | null;
  webUrl?: string | null;
  parentReference?: { driveId?: string; id?: string | null; path?: string | null };
  createdBy?: IdentitySet | null;
  lastModifiedBy?: IdentitySet | null;
  folder?: { childCount?: number };
  file?: { mimeType?: string };
  root?: object;
  remoteItem?: DriveItem & { parentReference?: { driveId?: string } };
  shared?: object;
  "@microsoft.graph.downloadUrl"?: string;
}

export interface Permission {
  id: string;
  roles?: string[];
  link?: { type?: string; webUrl?: string; scope?: string; preventsDownload?: boolean };
  grantedToV2?: IdentitySet;
  grantedTo?: IdentitySet;
  expirationDateTime?: string | null;
  hasPassword?: boolean;
}

export interface MailFolder {
  id: string;
  displayName: string;
  parentFolderId?: string;
  childFolderCount?: number;
  unreadItemCount?: number;
  totalItemCount?: number;
  wellKnownName?: string | null;
}

/** Servereinstellung eines weiteren E-Mail-Kontos (TLS direkt oder STARTTLS, nie unverschlüsselt) */
export interface MailServer { host: string; port: number; security: "tls" | "starttls" }

/** Weiteres E-Mail-Konto (/me/externalMailAccounts, IdiotenCloud-Erweiterung); das Passwort kommt nie zurück */
export interface ExternalMailAccount {
  id: string;
  displayName: string;
  senderName: string | null;
  emailAddress: string;
  userName: string;
  imap: MailServer;
  smtp: MailServer;
  saveToSentItems: boolean;
  status: "ok" | "error" | "unchecked";
  lastError: { code: string; message: string; dateTime: string } | null;
  lastCheckedDateTime: string | null;
  createdDateTime: string;
}

/** Freigegebenes Postfach (/me/sharedMailboxes, IdiotenCloud-Erweiterung): Dovecot-ACL auf ein anderes Postfach */
export interface SharedMailbox {
  /** Adresse des Postfachs (Pfad /users/{id}) */
  id: string;
  emailAddress: string;
  displayName: string;
  folderCount?: number;
}

/** Vorschlag der Erkennung (…/externalMailAccounts/discover) */
export interface MailDiscovery {
  emailAddress: string;
  source: "builtin" | "ispdb" | "autoconfig" | "mx" | "guess";
  provider: string | null;
  supported: boolean;
  userName: string;
  imap: MailServer | null;
  smtp: MailServer | null;
  saveToSentItems: boolean;
  appPasswordRequired: boolean;
  hints: { code: string; message: string }[];
}

export interface ItemBody { contentType: "text" | "html"; content: string }

export interface Message {
  id: string;
  subject: string;
  bodyPreview?: string;
  body?: ItemBody;
  from?: Recipient | null;
  sender?: Recipient | null;
  toRecipients?: Recipient[];
  ccRecipients?: Recipient[];
  bccRecipients?: Recipient[];
  replyTo?: Recipient[];
  receivedDateTime?: string;
  sentDateTime?: string;
  isRead?: boolean;
  isDraft?: boolean;
  hasAttachments?: boolean;
  importance?: "low" | "normal" | "high";
  flag?: { flagStatus: "notFlagged" | "flagged" | "complete" };
  parentFolderId?: string;
  conversationId?: string;
  categories?: string[];
  internetMessageId?: string | null;
  inferenceClassification?: "focused" | "other";
}

export interface Attachment {
  id: string;
  name: string;
  contentType?: string;
  size?: number;
  isInline?: boolean;
  contentId?: string | null;
  contentBytes?: string;
}

export interface Attendee { type?: "required" | "optional" | "resource"; emailAddress: EmailAddress; status?: { response?: string; time?: string } }

export interface Event {
  id: string;
  subject: string;
  bodyPreview?: string;
  body?: ItemBody;
  start: DateTimeTimeZone;
  end: DateTimeTimeZone;
  isAllDay?: boolean;
  isCancelled?: boolean;
  isOrganizer?: boolean;
  location?: { displayName?: string };
  attendees?: Attendee[];
  organizer?: Recipient;
  showAs?: string;
  type?: "singleInstance" | "seriesMaster" | "occurrence" | "exception";
  seriesMasterId?: string | null;
  recurrence?: unknown;
  responseStatus?: { response?: string };
  isOnlineMeeting?: boolean;
  onlineMeetingUrl?: string | null;
  categories?: string[];
  importance?: string;
  sensitivity?: string;
  isReminderOn?: boolean;
  reminderMinutesBeforeStart?: number;
  iCalUId?: string | null;
  calendarId?: string;
}

export interface Calendar { id: string; name: string; color?: string; hexColor?: string; isDefaultCalendar?: boolean; canEdit?: boolean; owner?: { name?: string; address?: string } }

export interface Contact {
  id: string;
  displayName: string;
  givenName?: string | null;
  surname?: string | null;
  emailAddresses?: EmailAddress[];
  businessPhones?: string[];
  homePhones?: string[];
  mobilePhone?: string | null;
  companyName?: string | null;
  department?: string | null;
  jobTitle?: string | null;
  personalNotes?: string;
  birthday?: string | null;
  categories?: string[];
  businessAddress?: Record<string, string | null> | null;
  homeAddress?: Record<string, string | null> | null;
}

export interface TodoTaskList { id: string; displayName: string; isOwner?: boolean; isShared?: boolean; wellknownListName?: string }
export interface TodoTask {
  id: string;
  title: string;
  body?: { content: string; contentType: string };
  importance?: "low" | "normal" | "high";
  status?: "notStarted" | "inProgress" | "completed" | "waitingOnOthers" | "deferred";
  dueDateTime?: DateTimeTimeZone | null;
  reminderDateTime?: DateTimeTimeZone | null;
  completedDateTime?: DateTimeTimeZone | null;
  isReminderOn?: boolean;
  categories?: string[];
  createdDateTime?: string;
  lastModifiedDateTime?: string;
}

export interface MailboxSettings {
  timeZone?: string;
  language?: { locale: string; displayName?: string };
  automaticRepliesSetting?: {
    status: "disabled" | "alwaysEnabled" | "scheduled";
    externalAudience: "none" | "contactsOnly" | "all";
    internalReplyMessage: string;
    externalReplyMessage: string;
    scheduledStartDateTime?: DateTimeTimeZone;
    scheduledEndDateTime?: DateTimeTimeZone;
  };
  dateFormat?: string;
  timeFormat?: string;
  archiveFolder?: string | null;
}

export interface SearchHit<T = Record<string, unknown>> { hitId: string; rank: number; summary: string; resource: T & { "@odata.type": string } }
export interface SearchResponse<T = Record<string, unknown>> { value: { searchTerms: string[]; hitsContainers: { hits: SearchHit<T>[]; total: number; moreResultsAvailable: boolean }[] }[] }
