import { BILLING_PLANS, FREE_BILLING_PLAN } from "@/src/lib/billing/catalog";
import { formatLimit, formatRupees } from "@/src/components/marketing/pricing-format";
import type { ContentBlock } from "./types";

const { creator, growth, agency } = BILLING_PLANS;
const creatorPrice = `${formatRupees(creator.monthlyPaise)} a month`;
const freeMessages = `${formatLimit(FREE_BILLING_PLAN.monthlyDeliveryLimit)} messages a month`;

/**
 * Questions that belong to one guide only, two to four per guide, keyed by its
 * path. They stand between the guide's first question and the one it shares
 * with others. Every answer describes what Linkar does today: check it when
 * that changes. seo-uniqueness.test.tsx says which guides need more of their own.
 */
export const moreQuestions: Readonly<Record<string, readonly ContentBlock[]>> = {
  // Features
  "/features/instagram-comment-to-dm": [
    ["Where does the private reply arrive?", "In the person’s inbox if they follow you, and in their message requests if they do not. Instagram adds a link to the post they commented on. That is a good reason to answer in public as well: ‘Sent! Look in your message requests too.’ A Linkar campaign can post that public reply for you."],
    ["Does it answer comments people left before I switched it on?", "No, only comments that arrive from then on. For an older post, add a line with the word to the caption or pin a comment, and people who still want the link will ask again. Instagram would refuse a private reply to a comment that is more than seven days old in any case."],
  ],
  "/features/instagram-dm-automation": [
    ["Should I tell customers that the answer is automatic?", "Yes, in half a sentence: ‘This is our automatic reply, a person reads the chat from 10 am.’ It explains why the answer came in a second, and why it may not fit an unusual question. A quick price list is welcome either way. A machine that pretends to be a person is not."],
    ["Can the same question be answered in Hindi and in English?", "Yes, with two automations. One listens for ‘kitna’, ‘kimat’ and ‘कीमत’ and answers in Hindi. The other listens for ‘price’ and ‘cost’ and answers in English. Linkar only looks at the words. It does not detect a language or translate, so change both texts when a price changes."],
  ],
  "/features/instagram-keyword-replies": [
    ["Do capital letters, emoji or Hindi letters matter?", "Capitals do not: PRICE, Price and price are the same word. An emoji can be a keyword, and so can a word in Devanagari, Tamil or Bengali script. Linkar looks for the whole word, so OPEN is found in ‘are you open?’ but not in ‘opening’. Endings in Indian languages are fine: ‘किताब’ is found in ‘किताबें’. It does not correct spelling, so add the common slips yourself."],
    ["How many words can one automation have?", "Up to 50, though five to ten are usually enough: the word itself, its plural, and the ways your customers really write it, such as ‘rate’, ‘rate list’ and ‘kitna’. If one list mixes prices with opening hours, make two automations. A single message cannot answer both well."],
  ],
  "/features/instagram-reel-comment-automation": [
    ["Can I set it up before the Reel is online?", "Yes. A campaign can wait for the next post you publish and attach itself to that one. This helps when a Reel goes out at 7 pm and the first comments follow within minutes. Check the messages in the preview beforehand, and leave a comment from another account once the Reel is live."],
    ["What happens when a Reel gets hundreds of comments in an hour?", "Instagram limits how many private replies an account may send in an hour. Linkar stays below that and sends the rest when there is room again, so some people wait a little on a very busy evening. Nobody drops out for that reason: a private reply stays possible for seven days after the comment."],
  ],
  "/features/instagram-story-reply-automation": [
    ["Can I tie the reply to one particular Story?", "Not directly. The automation listens to replies to all your Stories, and the word tells them apart. Use a fresh word for each offer, for example RAKHI in August and DIWALI in autumn, and switch the old one off afterwards. Otherwise a saved highlight can bring in last month’s word."],
    ["What happens to replies that are only an emoji?", "A laughing face does not contain your word, so it starts nothing and waits in the inbox like any other message. You can also turn it around and choose an emoji as the word: ‘Reply 🔥 for the link’ is quick to type on a phone, and nobody can misspell it."],
  ],
  "/features/instagram-story-mention-replies": [
    ["Can it tell praise from a complaint?", "No. Everyone who mentions you in a Story gets the same message, whether they loved the cake or found it stale. Write a thank-you that fits both: ‘Thanks for the mention! If something was not right, tell us here.’ Then look through the new mentions yourself once a day."],
    ["Is there time to add a personal line afterwards?", "Yes, within 24 hours of the mention you can write to the person from Linkar’s inbox, for example to ask whether you may repost the Story. If they answer, another 24 hours begin. Your own message also pauses automatic replies to them, so nothing talks over the two of you."],
  ],
  "/features/instagram-first-message-welcome": [
    ["Who counts as new?", "Anyone who has not written to this account since you connected it to Linkar. A customer who wrote last year is new to Linkar too, and can get the welcome once. Choose words that suit both: ‘Good to hear from you! Here is where to start’ is right for a stranger and for a regular."],
    ["Can the welcome offer choices to tap?", "Yes. Send quick replies, up to four, such as Prices, Timings, Location and Talk to us. A tap comes back as that word, so an automation listening for ‘prices’ answers it at once. That is easier than typing, above all for someone who does not know what to ask yet."],
  ],
  "/features/instagram-email-capture": [
    ["Can I ask for a phone number as well?", "Yes. Linkar asks for the email address first and then up to five questions of your own, and one of them can expect a phone number. It checks that the answer looks like one. Say why you need it: ‘We call once to confirm the delivery’ is clearer than ‘Phone?’."],
    ["Where can I use the addresses afterwards?", `They are saved in Contacts. You can pass each new one on to Google Sheets, a CRM or a newsletter tool through Zapier, Make or n8n. The ${growth.name} and ${agency.name} plans can also download all contacts as a CSV file. Keep a note of what people were told when they gave their address, and use it for that only.`],
  ],
  "/features/instagram-follow-gate": [
    ["Does Instagram allow a follow gate?", "Not as a condition. Meta’s spam rules do not allow making people follow an account before they get something they were promised. The check works technically, but the account that uses it carries the risk of being limited or banned. That is why Linkar leaves it off and warns you where you switch it on."],
    ["What is a safer way to win followers with a freebie?", "Give it to everyone and give them a reason to stay: ‘Part two comes on Friday, follow so you do not miss it.’ Put the invitation in the message with the link, and again on the last page of the download. A follow somebody chose is worth more than one they gave to get a file."],
  ],
  "/features/instagram-lead-qualification": [
    ["Why does Linkar ask for the email address first?", "So that a chat somebody leaves halfway is still useful. If a person gives the address and then gets on a train, you can write to them, and every answer they gave until then is saved. If you do not need an address, send quick replies to tap instead and answer each with its own automation."],
    ["Can the next question depend on the last answer?", "Not inside one automation: everyone gets the same questions in the same order. To branch, start with quick replies such as Wedding, Portrait and Product. Each tap can start an automation of its own, with the questions that belong to it, so nobody is asked about a mandap for a product shoot."],
  ],
  "/features/instagram-dm-follow-ups": [
    ["What is the difference between a follow-up and a sequence?", `A follow-up belongs to one chat: up to two short messages after an automation has answered. A sequence is a series of its own for people who gave their email address, and is part of the paid plans from ${creatorPrice}. For both, nothing is sent once 24 hours have passed since the person last wrote.`],
    ["What do quiet hours do to a reminder?", "They hold it back. With quiet hours from 10 pm to 8 am, a reminder due at midnight goes out in the morning. If Instagram’s 24 hours would be over by then, Linkar drops it. Answers to a message somebody has just sent are never held, whatever the time."],
  ],
  "/features/instagram-human-handoff": [
    ["Can an automation hand a chat over by itself?", "No. An automation can say that a person will answer, but somebody has to open the inbox. Give words such as HUMAN, COMPLAINT and ‘baat karni hai’ a reply with your working hours, and look in at fixed times. As soon as one of you writes back, automatic replies to that person pause."],
    ["When do automatic replies start again?", "Twelve hours after a message you wrote by hand. After Hand off to team, only when somebody resumes them. Resume automations ends either pause at once, for example when the complaint is settled and the customer would like the price list after all."],
  ],
  "/features/instagram-link-tracking": [
    ["Which plans count clicks?", `All of them, for the link a campaign delivers. Short links of your own are part of the paid plans, from ${creator.name} at ${creatorPrice}, including applicable GST. You choose their name and an end date, add campaign tags for your website’s statistics, and can use them in any automation or in your bio.`],
    ["How exact is the number of people behind a short link?", "It is a good estimate. Linkar counts every click, and separately how many different internet connections they came from. Someone who opens the link twice at home counts once. The same person on mobile data later counts again, and a family sharing one Wi‑Fi counts as one. Compare links with each other rather than single figures."],
  ],
  "/features/instagram-automation-analytics": [
    ["Can I see which Reel brings the most requests?", "Yes. Top posts in Insights lists the posts whose comments started the most replies, with the clicks that followed. Compare posts that have been online for about the same time: a Reel from last week has had seven days to collect comments, and yesterday’s has had one."],
    ["Why are there more replies than people?", "One person can get several. A campaign sends an opening message and then the link, and a form sends one question after every answer. Each of them counts towards your plan’s monthly messages. Look at people reached to judge a post, and at replies sent to judge which plan you need."],
  ],
  "/features/instagram-reply-ab-testing": [
    ["How many versions can I test at once?", "A campaign can hold your first text and up to five others, for the opening message and for the one with the link. Two are easier to read. With 100 requests, two versions reach about 50 people each and five reach about 20, which is too few to tell chance from a better line."],
    ["Which difference is worth acting on?", "A clear one, with enough people behind it. If each version went to 40 people, 22 taps against 18 can easily be chance, while 30 against 15 can hardly be. Until you see something like the second, keep both running or go with the version that is plainer to read."],
  ],
  "/features/no-code-instagram-flow-builder": [
    ["What happens to a running automation while I edit it?", "It keeps answering with the old text until you save. Linkar keeps every saved version, so you can go back to last week’s wording if the new one disappoints. To try something bold, duplicate the automation, change the copy and leave the original alone until you are happy."],
    ["What if two automations match the same message?", "The one with the higher priority answers. Priority is a number under the limits, and it starts at 0. Raise it for the specific one: ‘bridal price’ should reach your bridal price list before the general answer to ‘price’ gets a chance. Then test with exactly that sentence."],
  ],
  "/features/instagram-contact-management": [
    ["How do I find everyone who asked about one offer?", "Tag them. Open a contact, add a tag such as ‘Diwali hampers’, and the search in Contacts finds everyone who has it. Search also looks at names, email addresses and the colleague a contact is assigned to. Agree on the spelling of your tags once, or you will have three for the same thing."],
    ["Can my team share the contacts?", `Yes, everyone in the workspace sees the same ones. Assign a contact to a colleague and leave a note, so that the next person knows what was promised. ${creator.name} has ${creator.memberLimit} seats, ${growth.name} ${growth.memberLimit} and ${agency.name} ${agency.memberLimit}. The ${FREE_BILLING_PLAN.name} plan is for one person.`],
  ],
  "/features/facebook-comment-auto-reply": [
    ["Can it answer every comment on a post?", "Yes, but think of how it looks. The same thank-you eighty times under one post reads like a machine. Save several versions so that they take turns, or choose words and leave the rest to people. Answering everything suits a post that asks one thing, such as which town should get your next shop."],
    ["Can I still answer a comment myself?", "Yes, on Facebook, as you always have. The automatic reply does not close the thread, so add yours below it with what was missing. Comments that match none of your words stay untouched and wait for you, which is a good reason to keep the list of words short."],
  ],
  "/features/facebook-keyword-comment-replies": [
    ["Do Hindi and Hinglish words work under Page posts?", "Yes. ‘Rate kya hai?’, ‘कीमत?’ and ‘price pls’ can all lead to one public answer if RATE, कीमत and PRICE are on the list. Capitals make no difference. Write the reply in the language most readers of your Page share, because everybody sees it, not only the person who asked."],
    ["Can I keep the reply away from certain comments?", "Yes. Next to the words that start a reply you can list words to ignore. With REFUND and ‘not delivered’ on that list, ‘What is the price, and where is my refund?’ gets no cheerful price list. It stays there for a person, who will want to begin with an apology."],
  ],
  "/features/facebook-post-specific-replies": [
    ["How many posts can one reply cover?", "Up to 100 that you choose. If you keep adding to the list, the answer probably fits your whole Page, and Any post is the better setting. Keep a launch or a giveaway to its own one or two posts, so that it takes a minute to end and nothing is left behind."],
    ["Does it include posts I publish later?", "Only if you add them. A reply for chosen posts leaves new ones alone until you change the list. A reply for any post includes them from the start, which suits opening hours better than a Holi offer that ends on Sunday."],
  ],

  // Solutions
  "/solutions/content-creators": [
    ["Can the replies sound like me, Hindi and English mixed?", "Yes. You type every message yourself, so ‘Yeh raha aapka preset, enjoy!’ goes out exactly like that. The words that start it can be mixed too: LINK, PRESET, ‘link bhejo’ and ‘preset chahiye’ can all lead to one reply. Linkar never rewrites your text."],
    ["What if one Reel suddenly takes off?", `Check two numbers. Instagram limits replies per hour, so on a wild evening some arrive later. Your plan limits messages per month: the ${FREE_BILLING_PLAN.name} plan has ${formatLimit(FREE_BILLING_PLAN.monthlyDeliveryLimit)}, ${creator.name} ${formatLimit(creator.monthlyDeliveryLimit)}. When the month’s messages are used up, sending stops until you move up a plan or a new month begins. You are never charged extra.`],
  ],
  "/solutions/online-coaches": [
    ["How do I avoid calls with people who are not ready?", "Put the price range and the length of the programme in front of the booking link. One question helps as well, such as ‘What have you tried so far?’. The answer is saved with the contact, so you know before the call whether to talk about the programme or to send a free resource first."],
    ["Can I quote rupees in India and dollars elsewhere?", "Linkar does not know where a person lives. Write both on the overview page, for example ‘₹12,000 in India, $180 elsewhere’. If you advertise to two audiences, give each its own word: BATCH for one and ABROAD for the other, each with a page that shows one price and one payment method."],
  ],
  "/solutions/course-creators": [
    ["Can one word cover two courses?", "It can send a short message that names both, with a page to choose from. A word for each is better: EXCEL and TALLY can each give the dates and the fee straight away, and Insights shows which of the two people ask for. Print the word on the poster for each batch."],
    ["How do I invite people to a free demo class?", "Give DEMO its own reply with the date, the time in IST, the language of the class and the joining link. After each demo, put the next date in, or set Run until to its start. Someone who asks a day late is better off with ‘Next demo on Sunday’ than with a finished class."],
  ],
  "/solutions/ecommerce-brands": [
    ["What can I answer besides the product link?", "Everything your shop answers the same way each time: sizes, cash on delivery, delivery times, exchange within so many days. Make one automation per question, with SIZE, COD, DELIVERY and EXCHANGE as the words. ‘Is the blue one in stock?’ has a new answer every day, so leave it to the product page or a person."],
    ["How do I get ready for a Diwali sale?", "A week ahead, write down the posts and Stories of the sale and give each its word. Put the sale’s dates in Run from and Run until. Check that your plan’s monthly messages will last, and open every link on a phone. Afterwards, look for older automations that still point at sale prices."],
  ],
  "/solutions/small-businesses": [
    ["What does it cost a small shop?", `Nothing to begin with. The ${FREE_BILLING_PLAN.name} plan has ${FREE_BILLING_PLAN.automationLimit} automations and ${freeMessages}, and needs no card. ${creator.name} costs ${creatorPrice} and ${growth.name} ${formatRupees(growth.monthlyPaise)}, including applicable GST. One automation for prices and one for timings is a good start for a salon, a bakery or a tailor.`],
    ["Can I run it from my phone?", "Yes. Linkar opens in your phone’s browser, so there is nothing to install. You can read the inbox, answer a customer and switch an automation on or off between two customers. For writing your first automation a larger screen is more comfortable, but not necessary."],
  ],
  "/solutions/social-media-agencies": [
    ["Can I put several clients in one workspace?", `No, each client needs a workspace of their own, which they can see and control. One for everybody would mix their contacts, their results and their monthly limits. The ${agency.instagramConnectionLimit} Instagram accounts of the ${agency.name} plan are meant for one client with several brands or cities, not for ${agency.instagramConnectionLimit} clients.`],
    ["Which plan does a client need if we work on it with them?", `Count people first. A client and two of your team are three members, so ${creator.name} with its ${creator.memberLimit} seats is too small and ${growth.name} with ${growth.memberLimit} fits. Then count messages: ${growth.name} covers ${formatLimit(growth.monthlyDeliveryLimit)} a month. Every workspace has a plan of its own, so put this one in your proposal.`],
  ],
  "/solutions/affiliate-creators": [
    ["Do Amazon and Flipkart links work in the message?", "Yes, any link can be sent, and the shops’ own short links such as amzn.to are fine. Public shorteners such as bit.ly are not: Linkar refuses them, because they hide where a tap leads and make a message look like spam. Read your programme’s rules too, as some do not allow links in private messages."],
    ["How do I say that it is an affiliate link?", "In plain words and in the same message: ‘Affiliate link: I earn a small commission if you buy, and the price stays the same for you.’ Say it under the post as well, because that is where people decide to ask. A lone ‘#aff’ at the end of twenty hashtags does not tell anybody much."],
  ],
  "/solutions/podcasters": [
    ["Can I use the same word for every episode?", "Yes, if each clip has its own automation, limited to that clip. EPISODE under clip 12 then sends episode 12. A direct message has no clip to go by, so ask for a number there: ‘EP12’. Show the word on screen as well, for everyone who watches without sound."],
    ["Should I link to Spotify, YouTube or Apple Podcasts?", "Link to one page that offers all three, because a listener without Spotify is stuck on a Spotify link. Your podcast host may already make such a page for every episode. With a tracked link you see how often it was opened, and the page’s own figures show which app people chose."],
  ],
  "/solutions/newsletter-creators": [
    ["Can people sign up without leaving the chat?", "They can give you their address there: Linkar asks for it, checks its form and saves it. Getting it into Substack, Mailchimp or beehiiv is a second step, through Zapier, Make or n8n. Say in the chat which newsletter it is for and how often it comes, for example every Sunday morning."],
    ["Can I show a sample issue first?", "Yes. Send the link to your best issue as the first message and the sign-up page as the second. One automation can send up to three messages in a row. Pick an issue that still makes sense in a year: ‘How I file GST as a freelancer’ ages better than last week’s news."],
  ],
  "/solutions/fitness-coaches": [
    ["How do I answer ‘diet plan?’ in the comments?", "With a page about your plans: what they include, who writes them and what they cost in rupees. Do not send a diet. A plan that suits one person can harm another, for example with diabetes or during pregnancy, and a two-word comment tells you nothing about either."],
    ["Can it tell people about batches and timings?", "Yes. Give BATCH and TIMING a reply with your morning and evening slots, the place and the monthly fee. If slots fill up quickly, link to a page you can change from your phone instead of listing them in the message. A free trial class deserves a word and a date of its own."],
  ],
  "/solutions/beauty-brands": [
    ["What do I reply to ‘Will this suit my skin?’", "Not a verdict from a machine. Let the reply say what the product is made for, link to the full list of ingredients and offer an answer from your team: ‘Tell us your skin type and what irritates it.’ A person reads that and writes back. It takes longer, but it is an answer about their skin."],
    ["Can each shade have its own link?", "Yes, if each shade has its own page. Use the names the way people type them: ROSEWOOD, ‘rose wood’ and ‘shade 3’. For a bridal look with five products, one page that lists all five is kinder than five separate words, and easier for you to keep up to date."],
  ],
  "/solutions/fashion-brands": [
    ["How do I deal with ‘pp’ and ‘price?’ comments?", "Send the product page, with the price on it. PP, PRICE and ‘kitne ka hai’ can share one automation per post. Better still, write the price in the caption too. Then the people who comment want a size or a way to order, and your reply can start with the size chart instead."],
    ["Does it help with made-to-measure orders?", "With the first step. The reply can say what you stitch, how long it takes and what it starts at, then ask for an email address and the occasion, such as a wedding or Eid. Measurements and fabric belong in a chat with your team, who can ask back when something does not add up."],
  ],
  "/solutions/restaurants-cafes": [
    ["Can it send our Swiggy and Zomato links?", "Yes. Use ORDER and DELIVERY as the words and send one page with both links, your number for direct orders and the areas you deliver to. Keep the menu on a separate word: someone who wants to eat at your place on Saturday has no use for a delivery app."],
    ["What if someone asks for Jain food or a table for twelve?", "Let a person answer. ‘No onion, no garlic’ depends on today’s kitchen, and a table for twelve on tonight’s bookings. Give those words a reply that says when you read messages and shows the restaurant’s phone number, so that nobody waits in a chat at 8 pm on a Saturday."],
  ],
  "/solutions/photographers": [
    ["What should I ask before I quote a wedding?", "The dates, the city and the number of functions. Haldi, sangeet, wedding and reception over three days is a different job from one evening. Linkar asks for the email address first and can then put these three questions one after the other, so your quote starts from facts."],
    ["How do I send my portfolio?", "As a link to an album that opens without a login. Choose twenty pictures of the kind of shoot the person asked about instead of everything you have made. You can also send one photo straight into the chat, with a caption, and put the link to the rest in the next message."],
    ["What do I say when the date is already taken?", "Tell people yourself. The automatic reply cannot see your calendar, so let it ask for the date and name a time by which you answer, such as the same evening. If the date is gone, suggest another day or a colleague you trust. In wedding season that short message is remembered longer than any brochure."],
  ],
  "/solutions/event-organizers": [
    ["How do I make sure people find the venue?", "Send the event page and a Google Maps link in the same message, and name the nearest metro station or landmark. Give the gate time as well as the start. If the venue changes, message the people who registered through your ticket system, because the old address is already in many chats."],
    ["Can it sell tickets?", "It sends people to BookMyShow, your own checkout or whichever ticket seller you use. Payment, seats and the ticket itself come from there. Change the reply on the day you sell out: ‘Sold out, join the waiting list here’ saves you a long evening of apologies."],
  ],
  "/solutions/real-estate-teams": [
    ["What belongs in the first reply?", "What decides whether someone reads on: the locality, the carpet area, the price or its range, and the project’s RERA number. Put all of it on the listing page and the two or three most important facts in the message. ‘DM for price’ followed by a message without a price costs both of you time."],
    ["Can it tell buyers from brokers?", "It can ask. After the email address, a question such as ‘Are you buying for yourself or for a client?’ is saved with the contact, and your team reads it before they call. Linkar does not check the answer. Leave religion, caste, diet and family out of it: they have no place in a property enquiry."],
  ],
  "/solutions/travel-creators": [
    ["How do I keep an itinerary from going stale?", "Put the month and year at the top, for example ‘Spiti, checked in June’, and list what changes fastest: road openings, permits, fuel stops and hotel prices. When you update the page its address stays the same, so the replies that already point to it need no change."],
    ["Can one Reel offer an itinerary and a packing list?", "Yes, with two automations on the same Reel, one for ITINERARY and one for PACKING. Name both words in the caption. If someone writes both in one comment, only one reply goes out, because Instagram allows a single private reply to a comment. So link the packing list at the end of the itinerary too."],
  ],
  "/solutions/education-businesses": [
    ["Parents write for their children. Does that change anything?", "Yes: ask for as little as you can. A parent’s email address and the class or exam is enough to begin with. Leave the child’s full name, school and photo out of the chat. India’s data protection law has special rules for children’s data, so let the admissions office handle the rest."],
    ["Can I answer in more than one language?", "Yes. Words and replies can be in Hindi, Marathi, Tamil, Bengali or any other script. Make one automation per language, so that ‘फीस’ gets a Hindi answer and ‘fees’ an English one. Ask a colleague who speaks the language to read the text before you switch it on."],
  ],
  "/solutions/local-service-businesses": [
    ["Can it say whether we come to someone’s area?", "It can say where you work, but it does not look up an address. List the localities or pin codes in the reply if there are few, and link to a page if there are many. Then ask for the area as a question, so that whoever calls back knows whether the job is in reach."],
    ["Should the reply mention a visiting charge?", "If you have one, yes: the amount in rupees, what it covers and whether it comes off the final bill. ‘Visit ₹300, adjusted in the bill’ avoids an argument at the door. The quotation for the work itself has to wait until somebody has seen the leak, the wiring or the wall."],
  ],
  "/solutions/digital-product-sellers": [
    ["Can buyers pay inside the chat?", "No. The message links to your checkout, for example a Razorpay payment page, Gumroad or your own shop, and the file comes from there once it is paid. Never put the open link to a paid file in an automatic reply. One person shares it in a group, and it is free for everybody."],
    ["How do I offer a free sample and the paid pack together?", "Give each its own word: SAMPLE sends the free pages at once, and PACK opens the product page with the price. Write both in the caption. Put a link to the full pack at the end of the sample, so that people who liked it do not have to find the post again."],
  ],

  // Templates
  "/templates/comment-guide-delivery": [
    ["Can the reply contain the PDF itself?", "It contains a link to it. Put the PDF on your site, Google Drive or a similar service, allow anyone with the link to open it, and paste the link into the reply. Open it once on a phone that is signed out. A guide that asks for access brings you the same people again, this time annoyed."],
    ["Does ‘guide pls’ work as well as GUIDE?", "Yes. The word can stand inside a sentence, and capitals do not matter, so ‘guide pls’ and ‘Guide bhejo na’ both start the reply. Add the other names your audience uses for it, such as CHECKLIST, NOTES or PDF, to the same automation instead of making one for each."],
    ["How do I know whether people open the guide?", "Insights counts the taps on a campaign’s link, so you see requests, sent messages and taps side by side. If many ask and few tap, look at the message first: does its first line say what the guide is and how long it takes to read? Whether somebody reads to the end, only the place where the file is stored can tell."],
  ],
  "/templates/reel-shopping-link": [
    ["What about ‘price?’ comments on the same Reel?", "Add PRICE, RATE and ‘kitne ka’ next to SHOP. Someone who asks the price needs the same product page as someone who asks for the link. Leave the amount on the page rather than in the message, so that a sale does not leave last week’s price in your replies."],
    ["Can shoppers use UPI or cash on delivery?", "That is up to your shop: the message only opens the product page, and the checkout there offers whatever you have set up. If you take COD only up to a certain amount or in certain pin codes, say so on that page, so that nobody finds out at the last step."],
    ["What if the item sells out?", "Change the reply the same day. ‘The blue one is gone, the green one is here’ with a new link is honest and still useful. If nothing similar is left, link to a page where people can ask to be told about the restock, or switch the automation off. A tap that ends at ‘out of stock’ is a wasted one for both of you."],
    ["Can one Reel lead to several items?", "Yes, through one page that lists them. An outfit Reel can link to the kurta, the dupatta, the jhumkas and the juttis, in the order they appear. Separate words, such as KURTA and JHUMKA, only make sense when the pieces come from different shops. Number them in the video, so that ‘number 3 please’ means the same to everybody."],
  ],
  "/templates/story-offer-reply": [
    ["Can the recipe stop by itself when the offer ends?", "Yes. Set Run until to the day and time your offer closes. Requests after that get no answer, and none is sent later either. For a Diwali sale that ends at midnight, enter midnight here and write the same date and time on the offer page, so that the two never disagree."],
    ["Should I ask for a word or answer every Story reply?", "Ask for a word when the Story makes an offer. DEAL tells you what the person wants, while ‘so pretty!’ does not call for a price list. Answering any reply is possible too, and suits an account whose Stories always lead to the same place, such as a daily thali menu."],
    ["How long should a Story offer last?", "The Story itself is gone after 24 hours, so an offer that ends with it is easy to understand. If yours runs longer, post the word again each day, or save the Story as a highlight and put the last day in its title: ‘Until 31 Oct’. Name that day in the reply as well, because a screenshot of a Story has no date."],
  ],
  "/templates/story-mention-thank-you": [
    ["Can the thank-you include a discount code?", "Yes. Type the code into the message or link to a page that explains it. Everybody who mentions you gets the same text, so choose a code you are happy to see passed around, and say until when it is valid. Change the message on the day it expires."],
    ["Does a tag in a post or a comment count too?", "No, this recipe listens for mentions in Stories. A tag in a photo, a Reel’s caption or a comment does not start it. Look through those in the Instagram app from time to time and thank people by hand. It takes a few minutes a week, and the reply can be about their picture."],
  ],
  "/templates/first-message-welcome": [
    ["What if the first message is already a question?", "Then the person can get both: the welcome, and the answer from your price or timings automation. Keep the welcome to a line or two, so that it does not bury the answer. Try it once from an account that has never written to you, with ‘Hi, price?’ as the first message."],
    ["In which language should I greet people?", "In the one most of your visitors write in. Everybody gets the same text, because Linkar does not detect languages. A mixed line works too: ‘Namaste! Price list, timings ya booking? Bas likh dijiye.’ After that, keywords in Hindi and English can each lead to a reply in their own language."],
    ["Does the welcome go out at night too?", "Yes, at any hour. Quiet hours hold back reminders, sequences and broadcasts, but not the answer to somebody who has just written. So do not promise a person right away. ‘We read messages from 10 am to 7 pm, and here is our price list until then’ is true at noon and at 2 am."],
  ],
  "/templates/dm-price-list": [
    ["Can I send my rate card as a picture?", "Yes. Choose Photo as the message and give it a public link to the picture, with a caption. The link must open without a login. Send the page behind it as well: prices in a picture cannot be searched or copied, a screen reader cannot read them out, and GST notes get too small on a phone."],
    ["Which words do people use to ask for a price?", "PRICE alone misses many of them. Add RATE, RATES, CHARGES, COST, ‘kitna’, ‘kitne ka’ and PP, which is short for ‘price please’. If your audience writes in Hindi or Tamil script, add those words too. Linkar compares whole words, so ‘happy’ does not set it off because of its double p."],
  ],
  "/templates/dm-business-hours": [
    ["Can the answer change on a holiday?", "Yes, with a second automation. Give it the same words, the holiday message, a higher priority, and the holiday’s dates under Run from and Run until. On Holi it answers instead of the usual one, and the day after it falls silent by itself. For a single afternoon off, changing the linked page is quicker."],
    ["Which words should start the reply?", "HOURS, TIMING, TIMINGS, OPEN and CLOSED cover most English questions, and ‘kab tak’ and ‘khula hai’ the Hindi ones. A phrase counts when its words stand next to each other, so keep phrases short. Leave out ‘today’: it turns up in many messages that have nothing to do with your timings."],
  ],
  "/templates/dm-shipping-faq": [
    ["How do I answer ‘COD available?’", "Add COD and ‘cash on delivery’ to the words and answer them together with delivery: whether you offer it, up to which amount, and what it costs extra. If it depends on the pin code, link to the page where customers can check theirs. Linkar does not look up pin codes."],
    ["What about ‘Where is my order?’", "Give it a reply of its own. Someone who is waiting for a parcel does not want to read a shipping policy. Use ‘my order’, TRACKING and ‘not received’ as the words, ask for the order number, say when your team reads messages, and have a person look it up and answer from the inbox."],
    ["Should I promise a delivery time?", "Give a range and say when it starts: ‘3 to 5 working days after dispatch, up to 8 for Ladakh and the North East’. Mention what slows things down, such as festival weeks and heavy rain. A range you keep is better than a date you miss, and the courier’s tracking page can answer the rest."],
    ["How do I answer ‘Do you ship to Dubai?’", "If you ship abroad, say to which countries, roughly what it costs, and who pays the customs duty. If you do not, say so in one friendly line. Put ABROAD, DUBAI, USA and ‘outside India’ into an automation of their own with a higher priority, so that a customer in Nagpur never has to read about customs."],
  ],
  "/templates/email-resource-delivery": [
    ["Does Linkar send the email itself?", "Only when the builder shows no warning beside the email step. With the warning, Linkar saves the address but sends no email. Either way, put the link in the thank-you message, so that the person has it at once. You can also let your newsletter tool send the email, because Linkar passes every new address on through Zapier, Make or n8n."],
    ["Can this start from a comment?", "Not in one step. A comment gets a single private reply, and asking for an address takes a conversation. Let that reply invite the person to write a word back, for example ‘Send me CHECKLIST and I will set it up’, and run this recipe on their message."],
    ["What happens when someone mistypes the address?", "They get your retry message. Linkar asks again up to two times and then stops, and the chat stays open for your team. It checks the form of the address, not whether the mailbox exists, so ‘gmial’ instead of ‘gmail’ passes. For something important, have a person read the address back in the chat."],
    ["When is it better not to ask for an address?", "When the address has no job to do. A course in several parts or a file that is awkward on a phone is a good reason to ask. For a one-page checklist, send the link in the chat and be done. If people cannot see what you need their address for, expect a few made-up ones."],
  ],
  "/templates/course-enquiry": [
    ["How should I answer ‘fees?’", "With the amount. Say what it covers, whether GST is included and whether you take instalments, or link to the page that says so. Add FEES, FEE and ‘kitni fees’ to the words. Nobody should have to fill in a form to learn a price, and a clear figure saves both sides a phone call."],
    ["Can I ask which batch or city someone prefers?", "Yes. After the email address, Linkar can ask up to five questions of your own, one at a time, such as ‘Weekend or weekday batch?’ and ‘Pune or online?’. The answers are saved with the contact, so whoever calls back already knows them. Ask only what changes that call."],
  ],
  "/templates/webinar-registration": [
    ["Can Linkar remind people an hour before it starts?", "Only those who wrote to you in the last 24 hours, because Instagram allows no more. For everybody else the reminder has to come from your webinar tool or by email. So put the date, the time with ‘IST’, and an ‘Add to calendar’ link into the very first message."],
    ["What happens to requests after the webinar?", "Old posts keep collecting comments. Set Run until to the start of the webinar, so that nobody is invited to something that is over. If there is a recording, make a second automation with the same word that begins at that moment and sends the recording instead."],
    ["What belongs in the first message?", "The topic, the date, the start time in IST, how long it lasts, whether it is free, and the link to register. If people join from abroad, add one more time zone rather than five. Leave the joining link out. It comes from your webinar tool after registration, and one that is passed around lets in guests you never counted."],
  ],
  "/templates/collaboration-intake": [
    ["What should I ask a brand first?", "Linkar begins with the email address. Three questions after it are usually enough: which brand, what they would like you to make, and by when. Keep money out of the form and name your rate yourself, once you know whether it is one Story or a month of Reels."],
    ["Where do the pitches end up?", "In Contacts, each with the answers the person typed. Tag the good ones, add a note, or assign them to whoever handles brands for you, and answer from the inbox. A manager needs a seat in your workspace for that. For everyone you turn down, a two-line no is kinder than silence."],
  ],
  "/templates/giveaway-dm-entry": [
    ["How do I close entries on time?", "Set Run until to your closing time. Later messages get no answer, so nobody is thanked for an entry that came too late. Write the same date in the rules and in the post, with the year and ‘IST’, because giveaway posts keep travelling long after the prize has been sent."],
    ["What should the rules page say?", "Who can enter, from when until when, how the winner is picked, when and where you announce it, and what happens to people’s details afterwards. Add that Instagram does not run or sponsor the giveaway. Keep it to one screen in plain words. Where a law asks for more, for example for lotteries, ask somebody qualified."],
  ],
  "/templates/giveaway-comment-confirmation": [
    ["What if one person comments ten times?", "With Reply once per person switched on, they get one message and the other nine comments are left alone. Say in your rules whether extra comments count as extra entries, because the reply cannot tell them. The list of valid entries is yours to keep: count the comments, not the messages sent."],
    ["Can I announce the winner with it?", "No. The reply goes out moments after a comment, long before there is a winner. Announce the result in a post or Story and write to the winner yourself. Say in the rules that you will never ask a winner for a fee, an OTP or card details, so that a copied account has less of a chance."],
  ],
  "/templates/follow-gated-freebie": [
    ["How do I invite a follow without making it a condition?", "Send the freebie first and put the invitation below it: ‘Here is your checklist. If it helps, follow us for the next one.’ The person has what was promised either way. Leave the follow check off, which is how every new campaign starts, and write the same sentence in the caption."],
    ["What do people who already follow me notice of the check?", "Hardly anything. They tap the button in the first message, Linkar asks Instagram whether they follow you, and the link arrives. Someone who does not follow gets your other message, with a button to check again. With the check off, both get the link right after the first tap."],
    ["Can somebody follow, take the link and unfollow?", "Yes. Linkar asks Instagram once, at the moment of the tap. Whoever unfollows a minute later keeps the link, and nothing is taken back. That is one more reason to earn the follow with the next post instead. The number grows more slowly that way, but it tells you who wants to see more."],
  ],
  "/templates/lead-qualification": [
    ["How many questions can I ask?", "The email address, and up to five of your own after it. Each can expect a text, a phone number, a number or another email address, and Linkar asks again when an answer does not fit. Five is the limit, not the target. Two good questions and a phone call are often enough."],
    ["Can someone stop halfway?", "Yes. Give each question a few stop words, such as NO, SKIP or ‘baad mein’. When an answer is one of them, Linkar sends your closing message and asks nothing more. Whatever the person told you until then stays with their contact, and your team can take it from there."],
  ],
  "/templates/booking-link": [
    ["Which booking page can I use?", "Any page with a web address: Calendly, Cal.com, Google Calendar’s appointment page, your salon’s software or a form on your own site. Linkar sends the link and does not connect to the calendar behind it. Link to one service rather than the whole list, and tap through it once on a phone."],
    ["Can different services get different links?", "Yes. Make one automation per service, each with its own word, such as BRIDAL, HAIRCUT and TRIAL. A general BOOK reply can then name the three words for people who have not decided. Give the specific ones a higher priority, so that ‘book a trial’ opens the trial page."],
  ],
  "/templates/offer-follow-up": [
    ["When should the check-in go out?", "Within 24 hours of the person’s last message, or Linkar skips it. A delay of a few hours leaves room, while 23 hours leaves almost none. Think of the clock as well: a question at 10 pm and a delay of four hours makes a phone buzz at 2 am, unless you have set quiet hours."],
    ["How many check-ins can I add?", "Two at most, and one is usually plenty. Each has its own delay and text, and a button if you like. Anyone who answers STOP gets no more of them, from this automation or any other on that Instagram account. Make the second one different from the first, or leave it out."],
  ],
  "/templates/support-handoff": [
    ["How long do automatic replies stay paused?", "For 12 hours after somebody on your team writes by hand, in Linkar’s inbox or in the Instagram app. If they choose Hand off to team instead, the pause lasts until somebody resumes it. Use the second for a complaint that will take days, such as a refund or a replacement."],
    ["Can I give the chat to one particular colleague?", `Yes. Assign the contact to someone in your workspace and leave a note with what you know so far, so that the customer need not explain everything again. That takes more than one seat: ${creator.name} has ${creator.memberLimit}, ${growth.name} ${growth.memberLimit}. If you share one login today, give everyone their own first. Otherwise nobody can be assigned.`],
  ],
  "/templates/dm-link-menu": [
    ["How many links fit into the menu?", "One automation sends up to three messages, and each can carry a link or a button, so three pages is the natural size. For more, send up to four quick replies to tap, such as Prices, Timings, Booking and Help, and give each word an automation of its own."],
    ["How do people learn that they can write MENU?", "Tell them where they look: in your bio, in a highlight and at the end of the welcome message. ‘DM MENU for prices and timings’ says it all. Add slips such as MENUE and MANU to the words, and if you run a café, choose LINKS instead, because there MENU means food."],
  ],
  "/templates/facebook-product-faq": [
    ["Should the price stand in the public reply?", "If it is the same for everybody, yes. ‘₹1,499 with GST, delivery extra’ saves the next reader the question. If it changes often, say where the current price is instead. Old replies stay under the post, and a price from March helps nobody in October."],
    ["Will it answer a question asked in Marathi?", "It answers with the text you saved, in the language you wrote it in. For two languages, make two automations: ‘किंमत’ and ‘kimmat’ with a Marathi reply, ‘price’ and ‘rate’ with an English one. Linkar does not translate comments, so ask somebody who speaks the language to read the reply first."],
  ],
  "/templates/facebook-opening-hours": [
    ["What should a shop with several branches reply?", "Name the branch, or link to a page that lists them all, for example Andheri, Thane and Pune with their timings. ‘We open at 10’ under a post about the new branch sends people to the wrong door. If each branch has posts of its own, make one automation per branch and choose those posts."],
    ["Which comments ask about timings without the word ‘open’?", "‘Timing?’, ‘kab tak?’, ‘closed today?’ and ‘Sunday ko khula hai?’, for example. Add TIMING, TIMINGS, CLOSED and KHULA to the words. Then read last month’s comments on your own Page: what your visitors really write is a better guide than any list of ours."],
    ["Do I have to rewrite the reply for every holiday?", "No. Let it point to one page you keep current, such as the hours on your website or your Google Business Profile, and change only that before Holi, Ganesh Chaturthi or a day of stock-taking. If you type the hours into the reply itself, put a reminder in your calendar, because nobody else will remember that they are there."],
  ],
  "/templates/facebook-giveaway-reply": [
    ["Is it a problem that everyone can read the reply?", "No, if the text is neutral. Everybody may know that a comment arrived and where the rules are. Leave out names, phone numbers and anything about winning. Keep it to one sentence, and save two or three versions, because the same line under two hundred comments looks like a fault."],
    ["What do Facebook’s rules say about giveaways?", "That you follow the law, publish your rules, and state that Meta does not sponsor or run the promotion. You may not require or reward sharing, reposting or tagging others as a way to enter. Asking for a comment with an answer is the simple way to stay inside that. Read Meta’s policy for Pages before you start."],
  ],
  "/templates/facebook-support-acknowledgement": [
    ["What if the comment is an angry one?", "A cheerful automatic line under an angry comment makes things worse. Start the reply only with words that ask for help, such as HELP, SUPPORT or NOT WORKING, and put FRAUD, CHEATED and REFUND under Words to ignore. Those comments then wait for a person, who should not take until Monday."],
    ["What if someone posts their phone number in the thread?", "Everybody can see it, so act quickly: hide the comment on Facebook and write to the person through the Page’s own inbox. Linkar does not hide or delete comments. To make it less likely, say in the automatic reply where to go instead: your help page or your support address."],
  ],
};
