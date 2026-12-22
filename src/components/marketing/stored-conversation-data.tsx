/**
 * What Linkar stores about the people who comment on or message a connected
 * account, and why. The privacy policy and the data processing addendum both
 * show this list, so they cannot say different things. "You" is the customer
 * who connected the account.
 *
 * It follows the tables WebhookEvent, AutomationContact, AutomationParticipant,
 * AutomationExecution, OutboundDelivery, SequenceEnrollment and MessagingOptOut
 * and the clean-up in src/lib/automation/participant-retention.ts. Change it,
 * and both pages' dates, in the same change as those.
 */
export function StoredConversationData() {
  return (
    <ul>
      <li><strong>What they wrote.</strong> The text of every comment, message, Story reply and Story mention, a link to any attachment, the post or Story it belongs to, the button they tapped, and the time. You need it to read and answer conversations. If they take a message back, we delete its text.</li>
      <li><strong>Who they are.</strong> The identifier Meta gives them for your account, and their Instagram username or Facebook name when Meta sends it. It is how a reply reaches the right person, and only once.</li>
      <li><strong>A contact for each person.</strong> When you first and last heard from them, the email address and other answers they gave, the tags and notes your team adds, who on your team looks after them, a lead stage, and a score that goes up with clicks and answers. You use it to follow up.</li>
      <li><strong>What was sent to them.</strong> Which automation answered, the messages it and your team sent, also from the Instagram app, whether they went out, whether the person follows you when an automation checks that, and whether they opened a link. It prevents sending twice and fills your reports.</li>
      <li><strong>Whether they asked you to stop.</strong> We keep this even after their contact is deleted, so that no automation messages them again.</li>
    </ul>
  );
}
