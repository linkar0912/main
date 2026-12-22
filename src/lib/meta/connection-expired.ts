/** The subject and text of the note to a workspace's owners and admins when an account stops working. */
export function connectionExpiredNotice(username: string): [subject: string, body: string] {
  return [
    `Action needed: reconnect @${username}`,
    `The Instagram connection for @${username} expired, so its automations cannot reply. Messages that still reach Linkar are kept in the Inbox, but nobody gets an automatic reply, not even after you reconnect. Reconnect the account from Settings, and check the Instagram app for messages that are only there.`,
  ];
}
