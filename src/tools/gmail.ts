/**
 * @example
 * Claude CLI: "Find emails from john@company.com about the Q4 budget"
 * -> tool: gmail_search
 * -> input: { query: "from:john@company.com subject:Q4 budget", maxResults: 10 }
 * -> returns: array of matching messages with subject, from, date, snippet
 */

import { google, type gmail_v1 } from "googleapis";
import type { OAuth2Client } from "google-auth-library";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { wrapTool } from "../utils/toolWrapper.js";
import { normaliseError } from "../utils/errorHandler.js";
import type { GmailMessage } from "../types.js";

type ToolContent = { content: Array<{ type: "text"; text: string }> };

/**
 * Adapt a wrapped handler to MCP SDK callback typing.
 * @param handler Wrapped one-argument handler.
 * @returns SDK-compatible handler.
 */
function asMcpHandler<TInput>(
  handler: (input: TInput) => Promise<ToolContent>
): (input: TInput, extra: unknown) => Promise<{ [x: string]: unknown; content: Array<{ type: "text"; text: string }> }> {
  return handler as unknown as (
    input: TInput,
    extra: unknown
  ) => Promise<{ [x: string]: unknown; content: Array<{ type: "text"; text: string }> }>;
}

/**
 * Decode a base64url-encoded Gmail body chunk.
 * @param input Encoded Gmail payload segment.
 * @returns Decoded UTF-8 text.
 */
function decodeBase64Url(input: string): string {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  return Buffer.from(padded, "base64").toString("utf-8");
}

/**
 * Extract a specific header value from message headers.
 * @param headers Gmail header list.
 * @param name Header name to lookup.
 * @returns Header value or empty string.
 */
function getHeaderValue(headers: gmail_v1.Schema$MessagePartHeader[] | undefined, name: string): string {
  if (!headers) {
    return "";
  }

  const match = headers.find((header) => header.name?.toLowerCase() === name.toLowerCase());
  return match?.value ?? "";
}

/**
 * Recursively collect textual body content from a Gmail message part.
 * @param part Gmail payload part.
 * @returns Decoded plain text body.
 */
function collectBodyText(part: gmail_v1.Schema$MessagePart | undefined): string {
  if (!part) {
    return "";
  }

  const directBody = part.body?.data ? decodeBase64Url(part.body.data) : "";
  if (directBody.trim().length > 0) {
    return directBody;
  }

  const childParts = part.parts ?? [];
  const texts: string[] = [];

  for (const child of childParts) {
    const text = collectBodyText(child);
    if (text.trim().length > 0) {
      texts.push(text);
    }
  }

  return texts.join("\n").trim();
}

/**
 * Convert a Gmail API message into a normalized message summary.
 * @param message Gmail API message object.
 * @param includeBody Whether to include decoded body text.
 * @returns Normalized message summary.
 */
function toGmailMessage(message: gmail_v1.Schema$Message, includeBody: boolean): GmailMessage {
  const headers = message.payload?.headers;

  return {
    id: message.id ?? "",
    threadId: message.threadId ?? "",
    subject: getHeaderValue(headers, "Subject"),
    from: getHeaderValue(headers, "From"),
    date: getHeaderValue(headers, "Date"),
    snippet: message.snippet ?? "",
    body: includeBody ? collectBodyText(message.payload) : undefined
  };
}

/**
 * Parse message date into comparable epoch milliseconds.
 * @param value RFC822-like date string.
 * @returns Milliseconds since epoch.
 */
function toEpoch(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Encode a string as base64url, the transport encoding Gmail expects for raw messages.
 * @param input UTF-8 text.
 * @returns base64url-encoded text without padding.
 */
function encodeBase64Url(input: string): string {
  return Buffer.from(input, "utf-8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Encode a header value as an RFC 2047 encoded-word when it contains non-ASCII characters.
 * @param value Raw header value.
 * @returns Header-safe value.
 */
function encodeHeaderValue(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7F]*$/.test(value)) {
    return value;
  }

  return `=?UTF-8?B?${Buffer.from(value, "utf-8").toString("base64")}?=`;
}

/**
 * Strip CR/LF from a header value so it cannot inject extra headers.
 * @param value Raw header value.
 * @returns Single-line value.
 */
function sanitiseHeader(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

interface OutgoingMessage {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
}

/**
 * Build an RFC 2822 message and encode it for the Gmail API.
 * @param message Outgoing message fields.
 * @returns base64url-encoded raw message.
 */
function buildRawMessage(message: OutgoingMessage): string {
  const headers: string[] = [`To: ${message.to.map(sanitiseHeader).join(", ")}`];

  if (message.cc && message.cc.length > 0) {
    headers.push(`Cc: ${message.cc.map(sanitiseHeader).join(", ")}`);
  }

  if (message.bcc && message.bcc.length > 0) {
    headers.push(`Bcc: ${message.bcc.map(sanitiseHeader).join(", ")}`);
  }

  headers.push(`Subject: ${encodeHeaderValue(sanitiseHeader(message.subject))}`);

  if (message.inReplyTo) {
    headers.push(`In-Reply-To: ${sanitiseHeader(message.inReplyTo)}`);
  }

  if (message.references) {
    headers.push(`References: ${sanitiseHeader(message.references)}`);
  }

  headers.push("MIME-Version: 1.0", 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: 8bit");

  return encodeBase64Url(`${headers.join("\r\n")}\r\n\r\n${message.body}`);
}

/**
 * Look up the RFC 2822 Message-ID and References of an existing message, for threading replies.
 * @param gmail Gmail API client.
 * @param messageId Gmail message ID being replied to.
 * @returns Threading headers, empty when the message cannot be read.
 */
async function getThreadingHeaders(
  gmail: gmail_v1.Gmail,
  messageId: string
): Promise<{ inReplyTo?: string; references?: string; threadId?: string }> {
  const response = await gmail.users.messages.get({
    userId: "me",
    id: messageId,
    format: "metadata",
    metadataHeaders: ["Message-ID", "References"]
  });

  const rfcMessageId = getHeaderValue(response.data.payload?.headers, "Message-ID");
  const existingReferences = getHeaderValue(response.data.payload?.headers, "References");

  if (rfcMessageId.length === 0) {
    return { threadId: response.data.threadId ?? undefined };
  }

  return {
    inReplyTo: rfcMessageId,
    references: existingReferences.length > 0 ? `${existingReferences} ${rfcMessageId}` : rfcMessageId,
    threadId: response.data.threadId ?? undefined
  };
}

/**
 * Register all Gmail MCP tools on the server.
 * @param server MCP server instance.
 * @param auth Authenticated OAuth2 client.
 * @returns Void.
 */
export function registerGmailTools(server: McpServer, auth: OAuth2Client): void {
  server.tool(
    "gmail_search",
    "Search Gmail messages using Gmail query syntax (e.g. from:boss subject:report after:2025/01/01)",
    {
      query: z.string(),
      maxResults: z.number().min(1).max(50).default(10),
      includeBody: z.boolean().default(false)
    },
    asMcpHandler(
      wrapTool(
      "gmail_search",
      async (input: { query: string; maxResults: number; includeBody: boolean }, authClient: OAuth2Client) => {
        try {
          const gmail = google.gmail({ version: "v1", auth: authClient });
          const listResponse = await gmail.users.messages.list({
            userId: "me",
            q: input.query,
            maxResults: input.maxResults
          });

          const items = listResponse.data.messages ?? [];
          const result: GmailMessage[] = [];

          for (const item of items) {
            if (!item.id) {
              continue;
            }

            const message = await gmail.users.messages.get({
              userId: "me",
              id: item.id,
              format: input.includeBody ? "full" : "metadata",
              metadataHeaders: input.includeBody ? undefined : ["Subject", "From", "Date"]
            });

            if (message.data) {
              result.push(toGmailMessage(message.data, input.includeBody));
            }
          }

          return result;
        } catch (error) {
          throw normaliseError(error);
        }
      },
      auth
      )
    )
  );

  server.tool(
    "gmail_get_message",
    "Get the full content of a single Gmail message by its ID",
    {
      messageId: z.string()
    },
    asMcpHandler(wrapTool("gmail_get_message", async (input: { messageId: string }, authClient: OAuth2Client) => {
      try {
        const gmail = google.gmail({ version: "v1", auth: authClient });
        const response = await gmail.users.messages.get({
          userId: "me",
          id: input.messageId,
          format: "full"
        });

        const message = response.data;
        return {
          id: message.id ?? "",
          threadId: message.threadId ?? "",
          labelIds: message.labelIds ?? [],
          subject: getHeaderValue(message.payload?.headers, "Subject"),
          from: getHeaderValue(message.payload?.headers, "From"),
          to: getHeaderValue(message.payload?.headers, "To"),
          date: getHeaderValue(message.payload?.headers, "Date"),
          snippet: message.snippet ?? "",
          body: collectBodyText(message.payload)
        };
      } catch (error) {
        throw normaliseError(error);
      }
    }, auth))
  );

  server.tool(
    "gmail_get_thread",
    "Get all messages in a Gmail thread by thread ID",
    {
      threadId: z.string()
    },
    asMcpHandler(wrapTool("gmail_get_thread", async (input: { threadId: string }, authClient: OAuth2Client) => {
      try {
        const gmail = google.gmail({ version: "v1", auth: authClient });
        const response = await gmail.users.threads.get({
          userId: "me",
          id: input.threadId,
          format: "full"
        });

        const messages = response.data.messages ?? [];
        return messages.map((message) => ({
          id: message.id ?? "",
          threadId: message.threadId ?? "",
          subject: getHeaderValue(message.payload?.headers, "Subject"),
          from: getHeaderValue(message.payload?.headers, "From"),
          date: getHeaderValue(message.payload?.headers, "Date"),
          snippet: message.snippet ?? "",
          body: collectBodyText(message.payload)
        }));
      } catch (error) {
        throw normaliseError(error);
      }
    }, auth))
  );

  server.tool(
    "gmail_list_recent",
    "List the most recent emails from inbox",
    {
      maxResults: z.number().min(1).max(50).default(10),
      labelIds: z.array(z.string()).default(["INBOX"])
    },
    asMcpHandler(
      wrapTool(
      "gmail_list_recent",
      async (input: { maxResults: number; labelIds: string[] }, authClient: OAuth2Client) => {
        try {
          const gmail = google.gmail({ version: "v1", auth: authClient });
          const listResponse = await gmail.users.messages.list({
            userId: "me",
            labelIds: input.labelIds,
            maxResults: input.maxResults
          });

          const items = listResponse.data.messages ?? [];
          const result: GmailMessage[] = [];

          for (const item of items) {
            if (!item.id) {
              continue;
            }

            const message = await gmail.users.messages.get({
              userId: "me",
              id: item.id,
              format: "metadata",
              metadataHeaders: ["Subject", "From", "Date"]
            });

            if (message.data) {
              result.push(toGmailMessage(message.data, false));
            }
          }

          return result.sort((a, b) => toEpoch(b.date) - toEpoch(a.date));
        } catch (error) {
          throw normaliseError(error);
        }
      },
      auth
      )
    )
  );

  server.tool(
    "gmail_list_labels",
    "List all Gmail labels (system and user-defined) with their IDs, for use with gmail_modify_labels",
    {},
    asMcpHandler(
      wrapTool(
        "gmail_list_labels",
        async (_input: Record<string, never>, authClient: OAuth2Client) => {
          try {
            const gmail = google.gmail({ version: "v1", auth: authClient });
            const response = await gmail.users.labels.list({ userId: "me" });

            return (response.data.labels ?? []).map((label) => ({
              id: label.id ?? "",
              name: label.name ?? "",
              type: label.type ?? ""
            }));
          } catch (error) {
            throw normaliseError(error);
          }
        },
        auth
      )
    )
  );

  server.tool(
    "gmail_send_message",
    "Send an email. Set replyToMessageId to reply in-thread; threading headers are derived automatically.",
    {
      to: z.array(z.string()).min(1),
      subject: z.string(),
      body: z.string(),
      cc: z.array(z.string()).optional(),
      bcc: z.array(z.string()).optional(),
      replyToMessageId: z.string().optional()
    },
    asMcpHandler(
      wrapTool(
        "gmail_send_message",
        async (
          input: {
            to: string[];
            subject: string;
            body: string;
            cc?: string[];
            bcc?: string[];
            replyToMessageId?: string;
          },
          authClient: OAuth2Client
        ) => {
          try {
            const gmail = google.gmail({ version: "v1", auth: authClient });

            const threading = input.replyToMessageId
              ? await getThreadingHeaders(gmail, input.replyToMessageId)
              : {};

            const raw = buildRawMessage({
              to: input.to,
              cc: input.cc,
              bcc: input.bcc,
              subject: input.subject,
              body: input.body,
              inReplyTo: threading.inReplyTo,
              references: threading.references
            });

            const response = await gmail.users.messages.send({
              userId: "me",
              requestBody: { raw, threadId: threading.threadId }
            });

            return {
              sent: true,
              id: response.data.id ?? "",
              threadId: response.data.threadId ?? "",
              labelIds: response.data.labelIds ?? []
            };
          } catch (error) {
            throw normaliseError(error);
          }
        },
        auth
      )
    )
  );

  server.tool(
    "gmail_create_draft",
    "Create a draft email without sending it. Set replyToMessageId to draft an in-thread reply.",
    {
      to: z.array(z.string()).min(1),
      subject: z.string(),
      body: z.string(),
      cc: z.array(z.string()).optional(),
      bcc: z.array(z.string()).optional(),
      replyToMessageId: z.string().optional()
    },
    asMcpHandler(
      wrapTool(
        "gmail_create_draft",
        async (
          input: {
            to: string[];
            subject: string;
            body: string;
            cc?: string[];
            bcc?: string[];
            replyToMessageId?: string;
          },
          authClient: OAuth2Client
        ) => {
          try {
            const gmail = google.gmail({ version: "v1", auth: authClient });

            const threading = input.replyToMessageId
              ? await getThreadingHeaders(gmail, input.replyToMessageId)
              : {};

            const raw = buildRawMessage({
              to: input.to,
              cc: input.cc,
              bcc: input.bcc,
              subject: input.subject,
              body: input.body,
              inReplyTo: threading.inReplyTo,
              references: threading.references
            });

            const response = await gmail.users.drafts.create({
              userId: "me",
              requestBody: { message: { raw, threadId: threading.threadId } }
            });

            return {
              created: true,
              draftId: response.data.id ?? "",
              messageId: response.data.message?.id ?? "",
              threadId: response.data.message?.threadId ?? ""
            };
          } catch (error) {
            throw normaliseError(error);
          }
        },
        auth
      )
    )
  );

  server.tool(
    "gmail_modify_labels",
    "Add or remove labels on a message. Use this to archive (remove INBOX), mark read (remove UNREAD), or star (add STARRED).",
    {
      messageId: z.string(),
      addLabelIds: z.array(z.string()).default([]),
      removeLabelIds: z.array(z.string()).default([])
    },
    asMcpHandler(
      wrapTool(
        "gmail_modify_labels",
        async (
          input: { messageId: string; addLabelIds: string[]; removeLabelIds: string[] },
          authClient: OAuth2Client
        ) => {
          try {
            if (input.addLabelIds.length === 0 && input.removeLabelIds.length === 0) {
              throw new Error("Provide at least one label in addLabelIds or removeLabelIds.");
            }

            const gmail = google.gmail({ version: "v1", auth: authClient });
            const response = await gmail.users.messages.modify({
              userId: "me",
              id: input.messageId,
              requestBody: {
                addLabelIds: input.addLabelIds,
                removeLabelIds: input.removeLabelIds
              }
            });

            return {
              modified: true,
              id: response.data.id ?? "",
              labelIds: response.data.labelIds ?? []
            };
          } catch (error) {
            throw normaliseError(error);
          }
        },
        auth
      )
    )
  );

  server.tool(
    "gmail_trash_message",
    "Move a message to Trash. Recoverable with gmail_untrash_message; Gmail purges Trash after 30 days.",
    {
      messageId: z.string()
    },
    asMcpHandler(
      wrapTool(
        "gmail_trash_message",
        async (input: { messageId: string }, authClient: OAuth2Client) => {
          try {
            const gmail = google.gmail({ version: "v1", auth: authClient });
            const response = await gmail.users.messages.trash({ userId: "me", id: input.messageId });

            return {
              trashed: true,
              id: response.data.id ?? "",
              labelIds: response.data.labelIds ?? []
            };
          } catch (error) {
            throw normaliseError(error);
          }
        },
        auth
      )
    )
  );

  server.tool(
    "gmail_untrash_message",
    "Restore a message from Trash back to the mailbox",
    {
      messageId: z.string()
    },
    asMcpHandler(
      wrapTool(
        "gmail_untrash_message",
        async (input: { messageId: string }, authClient: OAuth2Client) => {
          try {
            const gmail = google.gmail({ version: "v1", auth: authClient });
            const response = await gmail.users.messages.untrash({ userId: "me", id: input.messageId });

            return {
              untrashed: true,
              id: response.data.id ?? "",
              labelIds: response.data.labelIds ?? []
            };
          } catch (error) {
            throw normaliseError(error);
          }
        },
        auth
      )
    )
  );
}
