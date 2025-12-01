const { Telegraf, Markup, session } = require('telegraf');
const sqlite3 = require('sqlite3').verbose();
const escapeHTML = require('escape-html');
const express = require('express');
const fetch = require('node-fetch');

// ---------- CONFIG ----------
const API_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_ID = parseInt(process.env.CHANNEL_ID);
const BOT_URL = process.env.BOT_URL;
const CONFESSION_NAME = "EAU Confession";
const CONFESSION_COOLDOWN = 30; 
const COMMENT_COOLDOWN = 10; 

const BAD_WORDS = new Set(["badword1","badword2","fuck","shit","bitch","asshole"]);
const AVATAR_EMOJIS = ["🗿","👤","👽","🤖","👻","🦊","🐼","🐵","🐥","🦄","😺","😎","🫥","🪄","🧋"];

// ---------- DB ----------
const DB_PATH = 'eaubot.db';
const db = new sqlite3.Database(DB_PATH);

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS confessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    channel_message_id INTEGER,
    author_id INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    confession_id INTEGER NOT NULL,
    text TEXT NOT NULL,
    avatar TEXT,
    timestamp INTEGER NOT NULL
  )`);
});

// ---------- Helpers ----------
let lastConfession = {};
let lastComment = {};

function checkProfanity(text) {
  const t = text.toLowerCase();
  for (const w of BAD_WORDS) if (t.includes(w)) return true;
  return false;
}

function formatConfessionMessage(conf_id, text) {
  return `👀 <b>${CONFESSION_NAME} #${conf_id}</b>\n\n${escapeHTML(text)}\n\n#Other`;
}

function buildChannelKeyboard(conf_id, comment_count, bot_username) {
  const view_url = `https://t.me/${bot_username}?start=view_${conf_id}`;
  const add_url = `https://t.me/${bot_username}?start=add_${conf_id}`;
  return Markup.inlineKeyboard([
    [Markup.button.url(`👀 Browse Comments (${comment_count})`, view_url)],
    [Markup.button.url("➕ Add Comment", add_url)]
  ]);
}

function buildCommentPageKeyboard(conf_id, page, total_pages, bot_username) {
  const buttons = [];
  const row = [];
  if (page > 1) row.push(Markup.button.callback("⬅️ Prev", `page:${conf_id}:${page-1}`));
  if (page < total_pages) row.push(Markup.button.callback("Next ➡️", `page:${conf_id}:${page+1}`));
  if (row.length) buttons.push(row);
  buttons.push([Markup.button.url("➕ Add Comment", `https://t.me/${bot_username}?start=add_${conf_id}`)]);
  return Markup.inlineKeyboard(buttons);
}

const topMenu = Markup.keyboard([["📝 Confess"], ["👀 Browse Confessions"]]).resize();

// ---------- Bot ----------
const bot = new Telegraf(API_TOKEN);
bot.use(session());

let BOT_USERNAME = "";

// ---------- Start Command ----------
bot.start(async (ctx) => {
  BOT_USERNAME = (await ctx.telegram.getMe()).username;
  const args = ctx.startPayload;
  await ctx.reply("Welcome to EAU Confessions — send an anonymous confession and I'll post it.", topMenu);

  if (args) {
    if (args.startsWith("view_")) {
      const conf_id = parseInt(args.split("_")[1]);
      return sendCommentsPage(ctx, conf_id, 1);
    }
    if (args.startsWith("add_")) {
      const conf_id = parseInt(args.split("_")[1]);
      ctx.session.addComment = { confession_id: conf_id };
      return ctx.reply("Send your comment:");
    }
  }
});

bot.command("help", (ctx) => ctx.reply("Use the buttons in the channel to interact with confessions."));

bot.hears("📝 Confess", (ctx) => ctx.reply("Send your confession now.", { reply_markup: { remove_keyboard: true } }));
bot.hears("👀 Browse Confessions", (ctx) => {
  ctx.reply("Browse confessions:", { reply_markup: { remove_keyboard: true } });
  ctx.reply("https://t.me/eauvents");
});

// ---------- Receive Confession or Comment ----------
bot.on('text', async (ctx) => {
  const uid = ctx.from.id;
  const now = Math.floor(Date.now()/1000);

  if (ctx.session.addComment) return processComment(ctx);

  const last = lastConfession[uid] || 0;
  if (now - last < CONFESSION_COOLDOWN) return ctx.reply(`Wait ${CONFESSION_COOLDOWN-(now-last)}s before sending another confession.`);

  const text = ctx.message.text.trim();
  if (!text) return ctx.reply("Empty confession.");
  if (checkProfanity(text)) return ctx.reply("Your confession contains banned words.");

  db.run("INSERT INTO confessions (text, timestamp, author_id) VALUES (?, ?, ?)", [text, now, uid], function(err) {
    if (err) return ctx.reply("Database error.");
    const conf_id = this.lastID;
    const formatted = formatConfessionMessage(conf_id, text);

    ctx.telegram.sendMessage(CHANNEL_ID, formatted, {
      parse_mode: "HTML",
      reply_markup: buildChannelKeyboard(conf_id, 0, BOT_USERNAME)
    }).then(sent => db.run("UPDATE confessions SET channel_message_id=? WHERE id=?", [sent.message_id, conf_id]))
      .catch(() => ctx.reply("Bot cannot post in channel."));

    lastConfession[uid] = now;
    ctx.reply(`Posted as ${CONFESSION_NAME} #${conf_id}`);
  });
});

// ---------- Process Comment ----------
async function processComment(ctx) {
  const data = ctx.session.addComment;
  const confession_id = data.confession_id;
  const uid = ctx.from.id;
  const now = Math.floor(Date.now()/1000);
  const last = lastComment[uid] || 0;

  if (now - last < COMMENT_COOLDOWN) {
    ctx.reply(`Wait ${COMMENT_COOLDOWN-(now-last)}s before commenting again.`);
    ctx.session.addComment = null;
    return;
  }

  const text = ctx.message.text.trim();
  if (!text) { ctx.reply("Comment canceled."); ctx.session.addComment = null; return; }
  if (checkProfanity(text)) { ctx.reply("Your comment contains banned words."); ctx.session.addComment = null; return; }

  const avatar = AVATAR_EMOJIS[Math.floor(Math.random()*AVATAR_EMOJIS.length)];
  const ts = Math.floor(Date.now()/1000);

  db.run("INSERT INTO comments (confession_id, text, avatar, timestamp) VALUES (?, ?, ?, ?)", [confession_id, text, avatar, ts], (err) => {
    if (err) return ctx.reply("DB error adding comment.");
    db.get("SELECT channel_message_id FROM confessions WHERE id=?", [confession_id], (err,row)=>{
      if (row && row.channel_message_id) {
        db.get("SELECT COUNT(*) as count FROM comments WHERE confession_id=?", [confession_id], (err,cntRow)=>{
          ctx.telegram.editMessageReplyMarkup(CHANNEL_ID, row.channel_message_id, undefined,
            buildChannelKeyboard(confession_id, cntRow.count, BOT_USERNAME)
          ).catch(()=>{});
        });
      }
    });
    lastComment[uid] = now;
    ctx.reply("Comment added!");
    ctx.session.addComment = null;
  });
}

// ---------- View Comments ----------
function sendCommentsPage(ctx, confession_id, page=1){
  const PAGE_SIZE=4;
  db.get("SELECT id, text FROM confessions WHERE id=?", [confession_id], (err, conf)=>{
    if(!conf) return ctx.reply("Confession not found.");
    db.get("SELECT COUNT(*) as total FROM comments WHERE confession_id=?", [confession_id], (err,countRow)=>{
      const total_pages = Math.max(1, Math.ceil(countRow.total / PAGE_SIZE));
      page = Math.max(1, Math.min(page, total_pages));
      const offset = (page-1)*PAGE_SIZE;

      db.all("SELECT id, text, avatar FROM comments WHERE confession_id=? ORDER BY id DESC LIMIT ? OFFSET ?", [confession_id,PAGE_SIZE,offset], (err, rows)=>{
        let body = `👀 <b>${CONFESSION_NAME} #${confession_id}</b>\n\n${escapeHTML(conf.text)}\n\n💬 Comments (page ${page}/${total_pages}):\n\n`;
        rows.forEach(r=>{
          const snippet = r.text.length<=250 ? r.text : r.text.slice(0,247)+"...";
          body += `${r.avatar} <b>Comment #${r.id}</b>\n${escapeHTML(snippet)}\n\n`;
        });
        ctx.replyWithHTML(body, buildCommentPageKeyboard(confession_id,page,total_pages,BOT_USERNAME));
      });
    });
  });
}

// ---------- Callback Handler ----------
bot.on('callback_query', (ctx)=>{
  const data = ctx.callbackQuery.data;
  if(!data.startsWith("page:")) return;
  const [_,conf,pg] = data.split(":");
  ctx.answerCbQuery();
  sendCommentsPage(ctx,parseInt(conf),parseInt(pg));
});

// ---------- Express + Webhook ----------
const app = express();
app.use(express.json());
app.use(bot.webhookCallback('/'));
bot.telegram.setWebhook(`${BOT_URL}/`);
const PORT = process.env.PORT || 3000;
app.listen(PORT, ()=>console.log(`Bot running on port ${PORT}`));

// ---------- Webhook Pinger ----------
setInterval(()=>{
  fetch(`${BOT_URL}/`).then(()=>console.log("Pinged webhook")).catch(()=>{});
}, 5*60*1000);
