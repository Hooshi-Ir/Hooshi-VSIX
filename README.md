<div align="center">
  <img src="media/banner.png" alt="هوشی — دستیار و ایجنت هوشمند کدنویسی در VS Code" width="100%" />
</div>

# هوشی برای VS Code — Hooshi AI

<div dir="rtl">

دستیار کدنویسی **هوشی** داخل VS Code: با Claude، GPT و Gemini کد بنویسید، توضیح بگیرید، باگ پیدا کنید و تغییرات را مستقیم در فایل‌ها اعمال کنید. بدون فیلترشکن و با پرداخت تومانی.

## نصب

- **Cursor، Windsurf، VSCodium، Antigravity:** در Extensions عبارت `Hooshi` را جستجو کنید ([Open VSX](https://open-vsx.org/extension/hooshi/hooshi-ai)).
- **VS Code / نصب دستی:** فایل `.vsix` را از [Releases](https://github.com/Hooshi-Ir/Hooshi-VSIX/releases/latest) بگیرید و با «Install from VSIX…» نصب کنید.
- مستندات کامل: [hooshi.ai/docs/vscode](https://hooshi.ai/docs/vscode) · گزارش مشکل: [GitHub Issues](https://github.com/Hooshi-Ir/Hooshi-VSIX/issues)

## اتصال

دو راه برای وصل شدن دارید (از نوار کناری هوشی یا دستور `Hooshi: تغییر روش اتصال`):

| روش | چطور |
|---|---|
| **حساب هوشی (اشتراک)** | «ورود با حساب هوشی» را بزنید؛ مرورگر باز می‌شود، وارد هوشی شوید و اتصال را تأیید کنید. مصرف از **سقف ۵ ساعته و هفتگی پلن** شما (همان سقف‌های وب‌اپ) کم می‌شود و فقط مدل‌های باز در پلن‌تان قابل انتخاب‌اند. |
| **کلید API** | کلیدی که با `hk-` شروع می‌شود را از [کنسول توسعه‌دهندگان](https://hooshi.ai/console/keys) بسازید و وارد کنید. هزینه با **قیمت API** و به **تومان** از **کیف پول API** کم می‌شود ([شارژ](https://hooshi.ai/console/billing))؛ محدودیت پلن ندارد و قیمت هر مدل در انتخاب‌گر دیده می‌شود. |

**اشتراک شخصی است.** نشست «ورود با حساب» به همان دستگاهی که وارد شده گره خورده است، هر ساعت خودکار تمدید می‌شود و حداکثر روی ۳ دستگاه فعال است (ورود چهارم، دستگاهی را که مدت بیشتری استفاده نشده خارج می‌کند). اگر نشست روی دستگاه دیگری، از شبکه‌های زیاد هم‌زمان، یا بیرون از این افزونه استفاده شود، خودکار لغو می‌شود. برای وصل کردن برنامه‌ها و ابزارهای دیگر از کلید API استفاده کنید. دستگاه‌های متصل را در [تنظیمات هوشی](https://hooshi.ai/app/settings) می‌بینید و قطع می‌کنید.

کلید و توکن فقط در حافظهٔ امن VS Code (SecretStorage) ذخیره می‌شوند.

## امکانات

- **عامل کدنویسی (Agent) — جدید در ۰٫۲**: هوشی خودش فایل‌های پروژه را فهرست می‌کند، می‌خواند و جستجو می‌کند، خطاهای VS Code را می‌بیند، با تأیید شما فایل‌ها را ویرایش می‌کند یا می‌سازد و فرمان اجرا می‌کند (ساخت، تست، git). هر فراخوانی ابزار به‌صورت یک مرحلهٔ جمع‌شونده با وضعیت ✓/✗ در چت دیده می‌شود. اگر مدل انتخابی از ابزار پشتیبانی نکند، به حالت قبلی (پیوست فایل) برمی‌گردد و این را در چت می‌گوید.
- **میزان فکر کردن (Effort)**: برای مدل‌های استدلالی، کنار انتخاب مدل بین «خودکار / کم / متوسط / زیاد / خیلی زیاد» انتخاب کنید.
- **مدیریت زمینه**: نشانگر پرشدن پنجرهٔ زمینهٔ مدل در پایین چت (هشدار بالای ۸۰٪)، دکمهٔ 🗜 و دستور `/compact [تمرکز]` برای خلاصه کردن گفتگوهای طولانی (چهار پیام آخر عیناً حفظ می‌شوند).
- **دستورهای اسلش** در جعبهٔ پیام: `/compact`، `/clear`، `/model`، `/effort <level>`، `/usage`.
- **مصرف**: دکمهٔ 📊 یا دستور `Hooshi: مصرف و سقف پلن / کیف پول API` — با حساب هوشی: درصد مصرف سقف ۵ ساعته و هفتگی و زمان آزاد شدن آن‌ها، نمودار تعداد درخواست روزانه و جدول مدل‌ها؛ با کلید API: موجودی کیف پول، نمودار هزینهٔ روزانه (تومان) و جدول مدل‌ها.
- **چت در تب ویرایشگر**: دستور `Hooshi: باز کردن در تب ویرایشگر` (`Ctrl+Alt+Shift+H`) همان گفتگو را کنار کدتان باز می‌کند؛ نوار کناری و تب یک گفتگوی مشترک دارند و تب پس از بارگذاری دوبارهٔ پنجره بازیابی می‌شود.
- **عیب‌یابی شبکه**: در خطای اتصال، علت دقیق (مثل `UND_ERR_CONNECT_TIMEOUT`، `ECONNRESET`، `ENOTFOUND` یا خطای گواهی SSL) با توضیح فارسی نشان داده می‌شود و جزئیات در Output ← Hooshi ثبت می‌شود. اگر درخواست قطعاً به سرور نرسیده باشد، یک بار خودکار تکرار می‌شود.
- **چت در نوار کناری**: پاسخ زنده، Markdown و رنگ‌آمیزی کد، انتخاب مدل، دکمهٔ توقف، تاریخچهٔ گفتگوهای هر پروژه. پرامپت آخر شما هنگام اسکرول بالای صفحه می‌ماند (و با اسکرول بالاتر، پرامپت قبلی) با دکمهٔ «نمایش بیشتر».
- **چند ایجنت هم‌زمان**: با «گفتگوی جدید» یا باز کردن گفتگوی دیگر، ایجنت در حال کار در پس‌زمینه ادامه می‌دهد؛ نوار بالای گفتگو همهٔ ایجنت‌های در حال کار را نشان می‌دهد و کلیک روی هر کدام همان گفتگو را باز می‌کند. پیامی که حین کار ایجنت می‌نویسید در صف می‌ماند و در پایان مرحلهٔ فعلی ارسال می‌شود.
- **پیوست زمینه**: فایل باز یا متن انتخاب‌شده خودکار پیوست می‌شود (با کلیک روی چیپ آن خاموش/روشن کنید). با «@ فایل» فایل‌های دیگر پروژه را اضافه کنید. اسکرین‌شات‌ها و تصویرها هم به‌عنوان عکس به مدل‌های بینایی می‌روند (Ctrl+V یا کشیدن روی کادر پیام).
- **روی هر بلوک کد**: کپی، درج در محل نشانگر، **اعمال** (نمایش تفاوت با فایل و دکمه‌های پذیرفتن/رد) و باز کردن در فایل جدید.
- **منوی راست‌کلیک ← هوشی**: توضیح کد، بازنویسی، یافتن و رفع باگ، نوشتن تست، مستندسازی، بهینه‌سازی.
- **ویرایش با دستور** (`Ctrl+I` / `Cmd+I`): بنویسید چه تغییری می‌خواهید؛ نتیجه به‌صورت diff نمایش داده می‌شود.
- **پیام کامیت**: دکمهٔ ✨ در بخش Source Control از روی تغییرات stage‌شده پیام Conventional Commit می‌سازد.
- **تکمیل خودکار کد** (ghost text): به‌طور پیش‌فرض خاموش است چون هر پیشنهاد از سقف پلن یا کیف پول API کم می‌کند. اگر سقف پر یا موجودی تمام شود، تکمیل خودکار موقتاً متوقف می‌شود.
- **نوار وضعیت**: مدل فعلی و نام پلن با درصد مصرف (یا موجودی کیف پول API به تومان)، با هشدار نزدیک شدن به سقف / موجودی کم.

### ابزارهای عامل و ایمنی

| ابزار | کار | تأیید شما |
|---|---|---|
| `list_files` | فهرست فایل‌ها (با رعایت `.gitignore`، بدون `node_modules`/`.git`/`dist`/`build`) | لازم نیست |
| `read_file` | خواندن فایل (با سقف اندازه و صفحه‌بندی خطوط) | لازم نیست |
| `search` | جستجوی متن یا regex در فایل‌های پروژه | لازم نیست |
| `get_diagnostics` | خطاها و هشدارهای VS Code | لازم نیست |
| `spawn_agents` | اجرای ایجنت‌های مستقل (۸ ایجنت هم‌زمان، بقیه در صف)، هر یک با زمینهٔ خودش؛ گزارش هر کدام برمی‌گردد | مانند ابزارهای خودشان |
| `edit_file` / `write_file` | ویرایش دقیق یا ساخت/بازنویسی فایل | **بله** — diff باز می‌شود و «پذیرفتن/رد» (در چت یا نوار عنوان diff). گزینهٔ «پذیرش خودکار ویرایش‌ها» فقط برای همان گفتگو است. |
| `run_command` | اجرای فرمان در ریشهٔ پروژه (با سقف زمان و خروجی) | **همیشه** — متن دقیق فرمان نمایش داده می‌شود؛ مگر پیشوندش در `hooshi.agent.allowedCommands` باشد (فرمان‌های زنجیره‌ای با `;` `&&` `|` `>` `$(…)` همیشه تأیید می‌خواهند). |

- همهٔ مسیرها باید داخل پوشه‌های فضای کاری باشند: `..`، مسیرهای مطلق بیرونی و symlinkهایی که به بیرون اشاره می‌کنند رد می‌شوند.
- فایل‌های حساس (`.env*`، `*.pem`، `*.key`، `id_rsa*`، `.npmrc`) فقط با اجازهٔ صریح شما برای همان فراخوانی خوانده یا نوشته می‌شوند و در جستجو نادیده گرفته می‌شوند.
- توکن ورود و کلید API شما هرگز در خروجی ابزارها قرار نمی‌گیرد (کلیدهای `hk-…` در خروجی‌ها حذف می‌شوند).
- در فضای کاری غیرمطمئن (Restricted Mode) ویرایش، نوشتن و اجرای فرمان غیرفعال است و عامل فقط می‌خواند.
- دکمهٔ توقف (■) مدل، ابزار در حال اجرا و فرمان‌ها را متوقف می‌کند. عامل تا پایان کار خودش ادامه می‌دهد و فقط اگر همان ابزارها را با همان ورودی‌ها چند بار پشت سر هم بخواهد (حلقهٔ تکراری) متوقف می‌شود.
- **هشدار:** فرمانی که تأیید می‌کنید با دسترسی کامل کاربر شما اجرا می‌شود؛ پیش از تأیید آن را بخوانید.

### نوار کناری دوم (Secondary Side Bar)

VS Code به افزونه‌ها اجازه نمی‌دهد مستقیماً در نوار کناری دوم قرار بگیرند (فقط Activity Bar و Panel). برای داشتن هوشی در سمت دیگر صفحه (مثل Claude Code یا Copilot Chat): آیکون هوشی را از Activity Bar بگیرید و روی نوار کناری دوم بکشید (یا `View → Appearance → Secondary Side Bar` و سپس کشیدن نمای «چت هوشی» به آن). VS Code این جای‌گذاری را به خاطر می‌سپارد. راه دیگر: باز کردن چت در تب ویرایشگر.

<!-- TODO: screenshots
![چت](media/screenshots/chat.png)
![ویرایش با دستور](media/screenshots/edit.png)
-->

## میان‌برها

| کلید | کار |
|---|---|
| `Ctrl+I` / `Cmd+I` | ویرایش با دستور |
| `Ctrl+Alt+H` / `Cmd+Alt+H` | باز کردن چت |
| `Ctrl+Alt+Shift+H` / `Cmd+Alt+Shift+H` | باز کردن چت در تب ویرایشگر |
| `Ctrl+Alt+L` / `Cmd+Alt+L` | افزودن متن انتخاب‌شده به چت |

## تنظیمات

| تنظیم | پیش‌فرض | توضیح |
|---|---|---|
| `hooshi.defaultModel` | `anthropic/claude-sonnet-5-5` | مدل پیش‌فرض چت و ویرایش |
| `hooshi.temperature` | `0.3` | خلاقیت پاسخ‌ها |
| `hooshi.maxTokens` | `8192` | حداکثر طول پاسخ |
| `hooshi.includeActiveFile` | `true` | پیوست خودکار فایل باز / متن انتخاب‌شده |
| `hooshi.systemPrompt` | — | دستورالعمل اضافه برای مدل (سبک کدنویسی تیم و …) |
| `hooshi.agent.enabled` | `true` | حالت عامل (ابزارهای پروژه) |
| `hooshi.agent.allowedCommands` | `[]` | پیشوند فرمان‌های مجاز بدون پرسش، مثل `["npm test", "git status"]` |
| `hooshi.showReasoning` | `true` | نمایش «روند فکر کردن» مدل |
| `hooshi.autoCompact` | `true` | خلاصه‌سازی خودکار تاریخچه وقتی زمینه از ۸۰٪ پنجرهٔ قابل‌استفاده بگذرد |
| `hooshi.showEditorTitleButton` | `true` | دکمهٔ «باز کردن در تب» در نوار عنوان ویرایشگر |
| `hooshi.inlineCompletions.enabled` | `false` | تکمیل خودکار (از سقف پلن یا کیف پول API) |
| `hooshi.inlineCompletions.model` | `anthropic/claude-haiku-5-5` | مدل سریع برای تکمیل خودکار |
| `hooshi.inlineCompletions.debounceMs` | `400` | مکث پیش از درخواست پیشنهاد |
| `hooshi.inlineCompletions.maxTokens` | `128` | طول هر پیشنهاد |
| `hooshi.apiBaseUrl` | `https://api.hooshi.ai` | آدرس API |
| `hooshi.siteUrl` | `https://hooshi.ai` | آدرس سایت (ورود، پلن‌ها، شارژ کیف پول API) |

## حریم خصوصی

در حالت عامل، محتوای فایل‌هایی که مدل می‌خواند و خروجی فرمان‌هایی که تأیید می‌کنید هم برای مدل ارسال می‌شود. کدی که در پیام‌ها می‌فرستید یا پیوست می‌کنید (فایل باز، متن انتخاب‌شده، فایل‌های «@ فایل»، diff کامیت و متن اطراف نشانگر در تکمیل خودکار) به سرور هوشی و سپس به سرویس‌دهندهٔ مدلی که انتخاب کرده‌اید (OpenAI، Anthropic، Google، xAI و …) ارسال می‌شود. افزونه هیچ داده‌ای برای تلمتری جمع نمی‌کند. اگر نمی‌خواهید فایل باز خودکار ارسال شود، `hooshi.includeActiveFile` را خاموش کنید.

</div>

---

## English

**Hooshi** brings Claude, GPT and Gemini into VS Code for Persian-speaking developers, either on your **Hooshi subscription** (sign in with your Hooshi account through the browser; usage counts against the plan's 5-hour and weekly limits) or pay-as-you-go in Toman at API prices with a **Hooshi API key** (`hk-…`, billed from the API wallet — top up at [hooshi.ai/console/billing](https://hooshi.ai/console/billing)).

Subscription sessions are personal and bound to the device that signed in: 1-hour access tokens with single-use rotating refresh tokens, up to 3 devices per account; a session used from another device, from too many networks at once, or outside the official extension is revoked automatically. Use an API key for anything else.

**New in 0.4**: account sign-in uses your subscription again (plan windows and per-plan models), API keys keep pay-as-you-go wallet billing; device-bound, auto-refreshing sessions.

**New in 0.2**

- **Coding agent**: the model can list, read and search workspace files, read VS Code diagnostics, edit/create files (shown as a diff you accept or reject, with an optional per-chat auto-accept) and run shell commands (always confirmed, unless the command prefix is in `hooshi.agent.allowedCommands`). Each tool call appears as a collapsible step. Models without the `tools` capability fall back to attach-context chat.
- **Effort** selector (Auto/Low/Medium/High/Extra-high) for reasoning models, sent as `reasoning_effort`; `hooshi.showReasoning` hides thinking text.
- **Context meter** (warns above 80%), **Compact** button and `/compact [focus]` (summarises older turns, keeps the last 4 messages); `hooshi.autoCompact` is on by default, at 80% of the usable context.
- **Slash commands**: `/compact`, `/clear`, `/model`, `/effort <level>`, `/usage`.
- **Usage view**: plan window percentages and reset times (account) or wallet balance and daily Toman cost (API key), per-model table.
- **Chat in an editor tab** (`Hooshi: باز کردن در تب ویرایشگر`, `Ctrl+Alt+Shift+H`), sharing one conversation with the sidebar and restored after reload. To put Hooshi in the **secondary side bar**, drag its Activity Bar icon there (VS Code does not let extensions contribute to it directly).
- **Network diagnostics**: connection errors name the cause (`UND_ERR_CONNECT_TIMEOUT`, `ECONNRESET`, `ENOTFOUND`, TLS certificate errors…) with a Persian explanation, details go to the *Hooshi* output channel, and a request is retried once only when it certainly never reached the server.

**Agent safety:** every path must resolve inside a workspace folder (`..`, foreign absolute paths and symlink escapes are rejected); `.env*`, `*.pem`, `*.key`, `id_rsa*`, `.npmrc` require per-call approval and are skipped by search; your token/API key never appears in tool output; in untrusted workspaces (Restricted Mode) edit/write/run tools are disabled. Commands you approve run with your user's permissions.

| Setting | Default | |
|---|---|---|
| `hooshi.agent.enabled` | `true` | agent tools on/off |
| `hooshi.agent.allowedCommands` | `[]` | command prefixes run without asking |
| `hooshi.showReasoning` | `true` | show reasoning text |
| `hooshi.autoCompact` | `true` | auto-compact at 80% of the usable context |
| `hooshi.showEditorTitleButton` | `true` | "open in editor tab" button in the editor title bar |

**Since 0.1**

- Sidebar chat with streaming Markdown, syntax highlighting, model picker, stop button and per-workspace history
- Active file / selection and `@file` attachments as context
- Code block actions: copy, insert at cursor, apply via diff preview (accept / reject), open in new file
- Editor commands: explain, refactor, find & fix bugs, write tests, add docs, optimize
- Edit with instruction (`Ctrl+I` / `Cmd+I`) with diff preview
- Conventional commit message generation in Source Control
- Optional inline completions (off by default — each suggestion is billed)

**Privacy:** code you send or attach goes to Hooshi and to the model provider you select. No telemetry is collected.

## Development

```bash
npm install
npm run watch      # then press F5 ("Run Hooshi Extension")
npm run typecheck
npm test
npm run package    # → hooshi-ai-<version>.vsix
```
