title: Privacy at Clude
description: What Clude stores about you, which companies work for us, and how you get rid of all of it.
---
<!--no-company-->
> This page is not finished: it does not name the company behind Clude yet.
<!--/no-company-->

Clude exists to remember things about you. So this page says exactly what that means: what we store, who else gets to see it, and how you get rid of it.<!--company--> Clude is run by Example Company.<!--/company-->

## In short

- You can read every note Clude has about you, correct it, and delete it. Deleting works at once.
- We do not sell your data, we show no advertising, and we do not follow you around the web.
- We do not train AI models with your notes, chats or files.
- You can take your notes and chats along in one file, and delete your whole account yourself, both in the [settings](/app/settings).

## What we store

**Your notes.** Short sentences that a language model writes from what you tell Clude or a connected app, or that you write yourself. With each note we keep where it came from, a date if it has one, what it said before, and a list of numbers that makes it searchable.

**Your chats.** What you write in Clude's chat, the answers, and which notes were used for them. A question and its answer are also kept in short pieces that can be searched, so that a later chat finds what you talked about before. These pieces go when you delete the chat, when you delete a note that came from them, and when you ask Clude to forget what they are about. Questions with a password in them are not kept that way. In a chat without memory, nothing becomes a note, and no other chat finds anything of it.

**Dreams.** While you are away, a language model goes over your notes and writes down what some of them may mean together. With each dream we keep which notes it came from. It is deleted when one of these notes is changed or deleted, when you delete the dream itself, and after about three months at the latest. Of a dream that you delete we remember which notes it came from, but not what it said, so that it doesn't come back. You can switch dreaming off in the settings, and then all dreams are deleted.

**Your attachments.** The files themselves are kept by Anthropic, whose model reads them, for as long as the chat exists. We keep the name and a small preview.

**Your account.** The number of your login, the email address or the short form of the wallet you signed in with, your plan, how you want to be answered if you have told us, and how much you use. Of a sign-in, an app connection or an API key we keep only a fingerprint and the time of the last use, and of a key also its first letters, so that you recognise it.

**For developers.** If you use our API for your own app, we store the memories of your users under the ids you give them, and the labels you add. Unless you switch it off, we also keep what was said in the conversations you hand over, word for word.

## In your browser

We set one cookie, which keeps you signed in for 30 days. Your browser also remembers a few settings, such as dark mode, the model you chose last, and what you typed on our start page before you signed in. Privy, the service that signs you in, keeps its own entries for that. Nothing of it is used for advertising or statistics.

## Who works for us

| Company | What for | What it receives |
| --- | --- | --- |
| Supabase | Our database, in Sydney, Australia | Everything we store |
| Vercel | Runs our program, in Sydney, Australia | Everything that passes through, and technical logs with internet addresses |
| Anthropic, USA | Claude answers in the chat, finds the facts worth noting, and dreams | What you write in the chat, your attachments, the notes and parts of earlier chats that fit, up to 300 of your notes for a dream, and conversations that developers hand over |
| Voyage AI, USA | Makes notes and conversations searchable | Notes, questions, chats with memory, and conversations that developers hand over |
| Privy, USA | Signing in | Your email address or wallet |
| Stripe | Payments | Your payment details and what stands on the invoice. We never see your whole card number. |

Anthropic's terms do not allow it to train models with what it receives from us. It deletes it after 30 days, unless its safety systems have flagged something or the law demands otherwise.

## Apps you connect

When you connect an app such as ChatGPT or Cursor, it can read your notes, and add, correct or delete them if you allowed that. What it does with them afterwards is up to that app and its own privacy rules. You can disconnect it at any time, and from then on it gets nothing more.

## How long

Notes, chats and your account stay until you delete them. What you delete leaves our database at once, also where a chat has shown it. There is one exception: when you ask Clude in a chat to forget something, its words stay below that answer so that you can take it back, until you delete the chat. The files of a deleted chat are deleted at Anthropic as well, usually within minutes. Copies in the backups of our database disappear when the backups expire. Stripe has to keep invoices for as long as the law says.

## Who can see it

Every request is limited to one account. What travels between you, us and the companies above is encrypted on the way. The service has to read your notes to work, so the people who run it could technically see them too. They only look when something is broken that cannot be repaired otherwise, or when you ask us for help.

## Your rights

You can see, correct, take along and delete your data yourself, without asking anybody.<!--help--> For everything else, write to [support@example.invalid](mailto:support@example.invalid).<!--/help-->

If you use somebody else's app that works with our API, ask the makers of that app first. They decide what is sent to us, and one call removes everything we hold under the name they use for you.
