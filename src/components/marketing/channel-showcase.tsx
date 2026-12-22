import Link from "next/link";
import { FacebookGlyph } from "../facebook-glyph";
import { InstagramGlyph } from "../instagram-glyph";
import { facebookPagesWaiting } from "./facebook-availability";
import { Reveal } from "./reveal";
import styles from "./channel-showcase.module.css";

const channels = [
  {
    id: "instagram",
    name: "Instagram",
    eyebrow: "Private conversations",
    body: "Start private replies, direct messages, and follow-gated campaigns from real audience signals.",
    icon: <InstagramGlyph size={38} brand />,
    href: "/features",
    linkLabel: "Explore Instagram automation features",
  },
  {
    id: "facebook",
    name: "Facebook Pages",
    eyebrow: facebookPagesWaiting ? "Waiting for Meta’s approval" : "Public conversations",
    body: facebookPagesWaiting
      ? "Public replies to comments on your Page’s posts. Meta has not approved this yet, so a new Page cannot be connected."
      : "Send public replies to top-level Page comments while ignoring Page-authored and nested replies.",
    icon: <FacebookGlyph size={38} brand />,
    href: "/features/facebook-comment-auto-reply",
    linkLabel: "Explore Facebook Page comment replies",
  },
] as const;

export function ChannelShowcase() {
  return (
    <Reveal
      as="section"
      id="channels"
      className={styles.section}
      aria-labelledby="channels-title"
      data-reduced-motion-state="visible"
    >
      <div className={styles.grid} aria-hidden="true" />
      <div className={styles.frame}>
        <header className={styles.header}>
          <p>Supported channels</p>
          <h2 id="channels-title">Instagram and Facebook automation</h2>
          <span>Each channel is handled on its own terms.</span>
        </header>
        <div className={styles.cards}>
          {channels.map((channel) => (
            <article className={styles.card} key={channel.id} data-channel={channel.id}>
              <div className={styles.cardTop}>
                <span className={styles.icon} aria-hidden="true">{channel.icon}</span>
              </div>
              <p className={styles.eyebrow}>{channel.eyebrow}</p>
              <h3>{channel.name}</h3>
              <p className={styles.body}>{channel.body}</p>
              {/* Each card links to the guides for its own channel, named in the
                  link text so the anchor says where it goes. */}
              <Link href={channel.href}>{channel.linkLabel} <span aria-hidden="true">&#8594;</span></Link>
            </article>
          ))}
        </div>
      </div>
    </Reveal>
  );
}
