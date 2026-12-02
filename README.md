# هوشی برای VS Code — Hooshi

<div dir="rtl">

دستیار کدنویسی **هوشی** داخل VS Code: با Claude، GPT، Gemini و Grok کد بنویسید، توضیح بگیرید، باگ پیدا کنید و تغییرات را مستقیم در فایل‌ها اعمال کنید. بدون فیلترشکن و با پرداخت تومانی.

## نصب

- **Cursor، Windsurf، VSCodium، Antigravity:** در Extensions عبارت `Hooshi` را جستجو کنید ([Open VSX](https://open-vsx.org/extension/hooshi/hooshi-ai)).
- **VS Code / نصب دستی:** فایل `.vsix` را از [Releases](https://github.com/Hooshi-Ir/Hooshi-VSIX/releases/latest) بگیرید و با «Install from VSIX…» نصب کنید.
- مستندات کامل: [hooshi.ai/docs/vscode](https://hooshi.ai/docs/vscode) · گزارش مشکل: [GitHub Issues](https://github.com/Hooshi-Ir/Hooshi-VSIX/issues)

## اتصال

دو راه برای وصل شدن دارید (از نوار کناری هوشی یا دستور `Hooshi: تغییر روش اتصال`):

| روش | هزینه | چطور |
|---|---|---|
| **اشتراک هوشی** | از اعتبار پلن ماهانهٔ شما | «ورود با اشتراک هوشی» را بزنید؛ مرورگر باز می‌شود، وارد هوشی شوید و اتصال را تأیید کنید. |
| **کلید API** | پرداخت به‌ازای مصرف از کیف پول API | کلیدی که با `hk-` شروع می‌شود را از [کنسول توسعه‌دهندگان](https://hooshi.ai/console/keys) بسازید و وارد کنید. |

کلید و توکن فقط در حافظهٔ امن VS Code (SecretStorage) ذخیره می‌شوند.

## امکانات

- **چت در نوار کناری**: پاسخ زنده، Markdown و رنگ‌آمیزی کد، انتخاب مدل، دکمهٔ توقف، تاریخچهٔ گفتگوهای هر پروژه.
- **پیوست زمینه**: فایل باز یا متن انتخاب‌شده خودکار پیوست می‌شود (با کلیک روی چیپ آن خاموش/روشن کنید). با «@ فایل» فایل‌های دیگر پروژه را اضافه کنید.
- **روی هر بلوک کد**: کپی، درج در محل نشانگر، **اعمال** (نمایش تفاوت با فایل و دکمه‌های پذیرفتن/رد) و باز کردن در فایل جدید.
- **منوی راست‌کلیک ← هوشی**: توضیح کد، بازنویسی، یافتن و رفع باگ، نوشتن تست، مستندسازی، بهینه‌سازی.
- **ویرایش با دستور** (`Ctrl+I` / `Cmd+I`): بنویسید چه تغییری می‌خواهید؛ نتیجه به‌صورت diff نمایش داده می‌شود.
- **پیام کامیت**: دکمهٔ ✨ در بخش Source Control از روی تغییرات stage‌شده پیام Conventional Commit می‌سازد.
- **تکمیل خودکار کد** (ghost text): به‌طور پیش‌فرض خاموش است چون هر پیشنهاد از اعتبار شما کم می‌کند.
- **نوار وضعیت**: مدل فعلی و اعتبار باقی‌مانده / موجودی کیف پول.

<!-- TODO: screenshots
![چت](media/screenshots/chat.png)
![ویرایش با دستور](media/screenshots/edit.png)
-->

## میان‌برها

| کلید | کار |
|---|---|
| `Ctrl+I` / `Cmd+I` | ویرایش با دستور |
| `Ctrl+Alt+H` / `Cmd+Alt+H` | باز کردن چت |
| `Ctrl+Alt+L` / `Cmd+Alt+L` | افزودن متن انتخاب‌شده به چت |

## تنظیمات

| تنظیم | پیش‌فرض | توضیح |
|---|---|---|
| `hooshi.defaultModel` | `anthropic/claude-sonnet-5-5` | مدل پیش‌فرض چت و ویرایش |
| `hooshi.temperature` | `0.3` | خلاقیت پاسخ‌ها |
| `hooshi.maxTokens` | `8192` | حداکثر طول پاسخ |
| `hooshi.includeActiveFile` | `true` | پیوست خودکار فایل باز / متن انتخاب‌شده |
| `hooshi.systemPrompt` | — | دستورالعمل اضافه برای مدل (سبک کدنویسی تیم و …) |
| `hooshi.inlineCompletions.enabled` | `false` | تکمیل خودکار (مصرف اعتبار دارد) |
| `hooshi.inlineCompletions.model` | `openai/gpt-5.4-nano` | مدل سریع برای تکمیل خودکار |
| `hooshi.inlineCompletions.debounceMs` | `400` | مکث پیش از درخواست پیشنهاد |
| `hooshi.inlineCompletions.maxTokens` | `128` | طول هر پیشنهاد |
| `hooshi.apiBaseUrl` | `https://api.hooshi.ai` | آدرس API |
| `hooshi.siteUrl` | `https://hooshi.ai` | آدرس سایت (ورود، خرید اعتبار) |

## حریم خصوصی

کدی که در پیام‌ها می‌فرستید یا پیوست می‌کنید (فایل باز، متن انتخاب‌شده، فایل‌های «@ فایل»، diff کامیت و متن اطراف نشانگر در تکمیل خودکار) به سرور هوشی و سپس به سرویس‌دهندهٔ مدلی که انتخاب کرده‌اید (OpenAI، Anthropic، Google، xAI و …) ارسال می‌شود. افزونه هیچ داده‌ای برای تلمتری جمع نمی‌کند. اگر نمی‌خواهید فایل باز خودکار ارسال شود، `hooshi.includeActiveFile` را خاموش کنید.

</div>

---

## English

**Hooshi** brings Claude, GPT, Gemini and Grok into VS Code for Persian-speaking developers, billed either from your **Hooshi subscription** (sign in through the browser) or pay-as-you-go with a **Hooshi API key** (`hk-…`).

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
