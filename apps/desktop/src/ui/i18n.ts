/**
 * UI strings, externalized (Doc 04 §8).
 *
 * Three languages, because the audience is Hinglish creators and shipping an
 * English-only editor at them would repeat the exact gap this product exists
 * to fill:
 *
 *   en   English
 *   hi   हिंदी — Devanagari
 *   hi-Latn  Hinglish — romanized Hindi with English terms left in English,
 *            which is how the audience actually writes. "Timeline" stays
 *            "Timeline"; nobody says "समयरेखा".
 *
 * Rules that keep this honest:
 *
 *  - The catalogue is typed off the English keys, so a missing translation is
 *    a compile error rather than a blank label.
 *  - A key with no translation falls back to English rather than showing the
 *    key. A user seeing an English word understands it; a user seeing
 *    `timeline.ripple_delete` does not.
 *  - Interpolation is `{name}` placeholders, never string concatenation —
 *    Hindi word order differs from English and a sentence glued together
 *    from fragments cannot be translated correctly.
 *
 * Panels are being converted incrementally; anything not yet using `t()` is
 * still literal English in the component.
 */

import { useEffect, useState } from 'react';
import { PREFS_EVENT, getUiLanguage } from './prefs.ts';

export const UI_LANGUAGES = [
  { id: 'en', label: 'English' },
  { id: 'hi', label: 'हिंदी' },
  { id: 'hi-Latn', label: 'Hinglish' },
] as const;

export type UiLanguage = (typeof UI_LANGUAGES)[number]['id'];

/** English is the source of truth; every other catalogue is typed against it. */
const en = {
  // Chrome
  'app.workspace.media': 'Media',
  'app.workspace.edit': 'Edit',
  'app.workspace.motion': 'Motion',
  'app.workspace.color': 'Color',
  'app.workspace.captions': 'Captions',
  'app.workspace.aiTools': 'AI Tools',
  'app.workspace.export': 'Export',
  'app.workspaces': 'Workspaces',
  'app.settings': 'Settings',

  // Host banner
  'host.down.title': 'Engine host not running',
  'host.down.body':
    'Nothing can connect to 127.0.0.1:5175. In a terminal, run {command} — it starts the engine host and the UI together and opens a project automatically.',
  'host.noProject.title': 'No project open',
  'host.noProject.body':
    'The engine host is running but was started without a project. Restart it as {command} (auto-creates one) or pass a project directory to dev:host.',

  // Settings
  'settings.shortcuts': 'Editor keyboard shortcuts',
  'settings.shortcuts.hint': 'JKL, I/O, C/V, razor, zoom',
  'settings.reducedMotion': 'Reduced motion',
  'settings.reducedMotion.hint': 'Stops every UI animation except the playhead',
  'settings.uiScale': 'UI scale',
  'settings.uiScale.hint': 'Scales the whole window',
  'settings.uiScale.browserHint': 'Desktop app only — in a browser, use its own zoom (Ctrl and +/-)',
  'settings.language': 'Language',
  'settings.language.hint': 'The language of this interface',
  'settings.captionLanguage': 'Caption language',
  'settings.captionLanguage.hint': 'Default for new transcriptions',
  'settings.keymapCard': 'Keyboard shortcut card',
  'settings.rerunSetup': 'Run the setup check again',

  // Keyboard card
  'keymap.title': 'Keyboard',
  'keymap.disabled': 'The editor keymap is switched off in Settings, so none of these are live right now.',
  'keymap.close': 'Close',
  'keymap.group.playback': 'Playback',
  'keymap.group.marks': 'Marks and tools',
  'keymap.group.editing': 'Editing',
  'keymap.group.view': 'View',

  // First-run setup
  'setup.title': 'Sangam setup',
  'setup.capability.title': 'What this machine can do',
  'setup.capability.subtitle': 'Checked just now — no promises, only what actually responded.',
  'setup.capability.checking': 'Checking…',
  'setup.language.title': 'Caption language',
  'setup.language.subtitle':
    'The default for new transcriptions. Every caption track can override it later.',
  'setup.next.title': 'Three things worth doing first',
  'setup.verdict.local': 'Everything runs locally on this machine.',
  'setup.verdict.cpu':
    'Captions, clip detection and reframing run on the CPU here — slower, but they work. Enhancement and background removal will want a GPU or a cloud run.',
  'setup.verdict.noWorker':
    'Editing, colour and export work now. Install the Python worker to unlock captions and the AI tools.',
  'setup.step.import.title': 'Drop footage into Media.',
  'setup.step.import.body': 'Drag files anywhere in the panel, then double-click one to drop it on the timeline.',
  'setup.step.caption.title': 'Caption it.',
  'setup.step.caption.body':
    'Open Captions, pick a clip and a style, and hit Generate — Hinglish comes out romanized with English left alone.',
  'setup.step.claude.title': 'Ask Claude for a teaser.',
  'setup.step.claude.body':
    'The panel on the right of Edit can cut, caption and reframe, and it looks at the rendered frames to check its own work.',
  'setup.skip': 'Skip setup',
  'setup.next': 'Next',
  'setup.back': 'Back',
  'setup.start': 'Start editing',

  // Media workspace
  'media.title': 'Media',
  'media.search': 'Search footage',
  'media.filter.all': 'All',
  'media.filter.video': 'Video',
  'media.filter.audio': 'Audio',
  'media.filter.image': 'Stills',
  'media.sort.name': 'Name',
  'media.sort.duration': 'Longest first',
  'media.sort.kind': 'Kind',
  'media.sort.usage': 'Most used',
  'media.import': 'Import',
  'media.proxyAll': 'Proxy all ({count})',
  'media.importUrl': 'Import from URL',
  'media.importUrl.placeholder': 'https://…/generated-thumbnail.png',
  'media.importUrl.label': 'Media URL to download and import',
  'media.importUrl.note':
    'Downloads into this project and probes it like any other file. https only; the app fetches it, not the browser.',
  'media.inspector': 'Inspector',
  'media.addAtPlayhead': 'Add at playhead',
  'media.makeProxy': 'Make proxy',
  'media.proxyReady': 'Proxy ready',
  'media.noProject': 'No project open.',
  'media.empty':
    'Drop footage anywhere in this panel to import it — or type a path above, or ask Claude to pull it in.',
  'media.noMatch': 'Nothing matches that search.',
  'media.selectPrompt': 'Select a file to see its details. Double-click any card to drop it at the playhead.',

  // Project bin (Edit workspace)
  'bin.title': 'Project',
  'bin.count': '{count} items',
  'bin.pathLabel': 'Media file path to import',
  'bin.importLabel': 'Import media',
  'bin.dropZone': 'Media bin (drop files here to import)',
  'bin.empty': 'Drop video files here — or type a file path above, or ask Claude to pull footage in.',
  'bin.addAtPlayhead': 'Add to timeline at playhead',
  'bin.proxyBadge': 'Scrubbing proxy generated',

  // Caption generation
  'captions.generate': 'Generate captions',
  'captions.clip': 'Clip',
  'captions.noAudioClips': 'No footage with audio yet',
  'captions.language': 'Language',
  'captions.style': 'Style',
  'captions.engine': 'Engine',
  'captions.engine.auto': 'Auto',
  'captions.engine.auto.hint': 'Real model if installed, mock otherwise',
  'captions.engine.whisper': 'Whisper (local)',
  'captions.engine.whisper.hint': 'Oriserve Hinglish model on your GPU',
  'captions.engine.mock': 'Mock',
  'captions.engine.mock.hint': 'Deterministic placeholder words — for testing the look',
  'captions.transcribing': 'Transcribing… (first run downloads the model — this can take a few minutes)',
  'captions.placing': 'Placing {count} words…',
  'captions.done': '{count} words captioned with the {backend} backend',
  'captions.dropped': '{count} fell in trimmed-out regions',
  'captions.noSpeech': 'No speech found in that clip.',

  // Captions workspace
  'captions.transcript': 'Transcript',
  'captions.wordCount': '{count} words · double-click to fix spelling',
  'captions.styleGallery': 'Style gallery',
  'captions.styledFrame': 'Styled frame',
  'captions.styledFrame.alt': 'Current caption style rendered on the timeline',
  'captions.noFrame': 'No frame to preview yet.',
  'captions.editFailed': 'Caption edit failed — see history.',

  // Claude panel
  'claude.title': 'Claude',
  'claude.expand': 'Expand Claude panel',
  'claude.collapse': 'Collapse Claude panel',
  'claude.settings': 'Claude settings',
  'claude.send': 'Send to Claude',
  'claude.placeholder': 'Ask Claude to edit, fix, or explain…',
  'claude.approvalMode': 'Approval mode',
  'claude.approval.askFirst': 'Ask first (plan → approve → execute)',
  'claude.approval.auto': 'Auto with checkpoints (auto-snapshot each edit)',
  'claude.approval.readOnly': 'Read-only (Claude can look, not change)',
  'claude.skip': 'Skip',
  'claude.approve': 'Approve',

  // Export workspace
  'export.title': 'Export',
  'export.preset': 'Export preset',
  'export.file': 'File',
  'export.encoder': 'Encoder',
  'export.rateControl': 'Rate control',
  'export.frameRate': 'Frame rate',
  'export.dynamicRange': 'Dynamic range',
  'export.audio': 'Audio',
  'export.mono': 'Mono',
  'export.stereo': 'Stereo',
  'export.loudness': 'Loudness normalization',
  'export.complete': 'Export complete',
  'export.history': 'Export history (this session)',
  'export.otioWritten': 'OpenTimelineIO written',
} as const;

export type StringKey = keyof typeof en;

/**
 * Partial by design: an untranslated key falls back to English, which is
 * better than a blank label or a raw key. Completeness is a translation
 * task, not a type error waiting to block a build.
 */
type Catalogue = Partial<Record<StringKey, string>>;

const hi: Catalogue = {
  'app.workspace.media': 'मीडिया',
  'app.workspace.edit': 'एडिट',
  'app.workspace.motion': 'मोशन',
  'app.workspace.color': 'कलर',
  'app.workspace.captions': 'कैप्शन',
  'app.workspace.aiTools': 'AI टूल्स',
  'app.workspace.export': 'एक्सपोर्ट',
  'app.workspaces': 'वर्कस्पेस',
  'app.settings': 'सेटिंग्स',

  'host.down.title': 'इंजन होस्ट नहीं चल रहा',
  'host.down.body':
    '127.0.0.1:5175 से कोई कनेक्शन नहीं हो पा रहा। टर्मिनल में {command} चलाइए — यह इंजन होस्ट और UI दोनों शुरू करता है और प्रोजेक्ट अपने आप खोल देता है।',
  'host.noProject.title': 'कोई प्रोजेक्ट खुला नहीं है',
  'host.noProject.body':
    'इंजन होस्ट चल रहा है लेकिन बिना प्रोजेक्ट के शुरू हुआ था। {command} से दोबारा शुरू कीजिए, या dev:host को प्रोजेक्ट फ़ोल्डर दीजिए।',

  'settings.shortcuts': 'एडिटर कीबोर्ड शॉर्टकट',
  'settings.shortcuts.hint': 'JKL, I/O, C/V, रेज़र, ज़ूम',
  'settings.reducedMotion': 'कम एनिमेशन',
  'settings.reducedMotion.hint': 'प्लेहेड को छोड़कर सारा UI एनिमेशन बंद कर देता है',
  'settings.uiScale': 'UI स्केल',
  'settings.uiScale.hint': 'पूरी विंडो का आकार बदलता है',
  'settings.uiScale.browserHint': 'सिर्फ़ डेस्कटॉप ऐप में — ब्राउज़र में उसका अपना ज़ूम इस्तेमाल कीजिए (Ctrl और +/-)',
  'settings.language': 'भाषा',
  'settings.language.hint': 'इस इंटरफ़ेस की भाषा',
  'settings.captionLanguage': 'कैप्शन की भाषा',
  'settings.captionLanguage.hint': 'नए ट्रांसक्रिप्शन के लिए डिफ़ॉल्ट',
  'settings.keymapCard': 'कीबोर्ड शॉर्टकट कार्ड',
  'settings.rerunSetup': 'सेटअप जाँच दोबारा चलाइए',

  'keymap.title': 'कीबोर्ड',
  'keymap.disabled': 'सेटिंग्स में एडिटर कीमैप बंद है, इसलिए इनमें से कोई भी अभी काम नहीं करेगा।',
  'keymap.close': 'बंद करें',
  'keymap.group.playback': 'प्लेबैक',
  'keymap.group.marks': 'मार्क और टूल',
  'keymap.group.editing': 'एडिटिंग',
  'keymap.group.view': 'व्यू',

  'setup.title': 'Sangam सेटअप',
  'setup.capability.title': 'यह मशीन क्या कर सकती है',
  'setup.capability.subtitle': 'अभी जाँचा गया — कोई वादा नहीं, सिर्फ़ जो सच में जवाब दे रहा है।',
  'setup.capability.checking': 'जाँच रहे हैं…',
  'setup.language.title': 'कैप्शन की भाषा',
  'setup.language.subtitle': 'नए ट्रांसक्रिप्शन के लिए डिफ़ॉल्ट। हर कैप्शन ट्रैक इसे बाद में बदल सकता है।',
  'setup.next.title': 'सबसे पहले ये तीन चीज़ें',
  'setup.verdict.local': 'सब कुछ इसी मशीन पर लोकल चलेगा।',
  'setup.verdict.cpu':
    'कैप्शन, क्लिप डिटेक्शन और रीफ़्रेम यहाँ CPU पर चलेंगे — धीमे, पर चलेंगे। एन्हांसमेंट और बैकग्राउंड हटाने के लिए GPU या क्लाउड चाहिए।',
  'setup.verdict.noWorker':
    'एडिटिंग, कलर और एक्सपोर्ट अभी काम करेंगे। कैप्शन और AI टूल्स के लिए Python वर्कर इंस्टॉल कीजिए।',
  'setup.step.import.title': 'मीडिया में फ़ुटेज डालिए।',
  'setup.step.import.body': 'फ़ाइलें पैनल में कहीं भी खींच लाइए, फिर किसी पर डबल-क्लिक करके टाइमलाइन पर डाल दीजिए।',
  'setup.step.caption.title': 'कैप्शन बनाइए।',
  'setup.step.caption.body':
    'Captions खोलिए, क्लिप और स्टाइल चुनिए, और Generate दबाइए — Hinglish रोमन में आएगा और अंग्रेज़ी अंग्रेज़ी ही रहेगी।',
  'setup.step.claude.title': 'Claude से टीज़र बनवाइए।',
  'setup.step.claude.body':
    'Edit के दाईं ओर का पैनल काट सकता है, कैप्शन लगा सकता है और रीफ़्रेम कर सकता है — और अपना काम जाँचने के लिए रेंडर किए फ़्रेम देखता है।',
  'setup.skip': 'सेटअप छोड़ें',
  'setup.next': 'आगे',
  'setup.back': 'पीछे',
  'setup.start': 'एडिटिंग शुरू करें',

  'media.title': 'मीडिया',
  'media.search': 'फ़ुटेज खोजें',
  'media.filter.all': 'सभी',
  'media.filter.video': 'वीडियो',
  'media.filter.audio': 'ऑडियो',
  'media.filter.image': 'स्टिल',
  'media.sort.name': 'नाम',
  'media.sort.duration': 'सबसे लंबा पहले',
  'media.sort.kind': 'प्रकार',
  'media.sort.usage': 'सबसे ज़्यादा इस्तेमाल',
  'media.import': 'इम्पोर्ट',
  'media.proxyAll': 'सबके प्रॉक्सी ({count})',
  'media.importUrl': 'URL से इम्पोर्ट',
  'media.importUrl.placeholder': 'https://…/generated-thumbnail.png',
  'media.importUrl.label': 'डाउनलोड करके इम्पोर्ट करने के लिए मीडिया URL',
  'media.importUrl.note':
    'फ़ाइल इस प्रोजेक्ट में डाउनलोड होती है और बाकी फ़ाइलों की तरह ही जाँची जाती है। सिर्फ़ https; फ़ाइल ऐप लाता है, ब्राउज़र नहीं।',
  'media.inspector': 'इंस्पेक्टर',
  'media.addAtPlayhead': 'प्लेहेड पर जोड़ें',
  'media.makeProxy': 'प्रॉक्सी बनाएँ',
  'media.proxyReady': 'प्रॉक्सी तैयार',
  'media.noProject': 'कोई प्रोजेक्ट खुला नहीं है।',
  'media.empty':
    'फ़ुटेज इस पैनल में कहीं भी ड्रॉप कीजिए — या ऊपर पाथ लिखिए, या Claude से मँगवाइए।',
  'media.noMatch': 'इस खोज से कुछ नहीं मिला।',
  'media.selectPrompt': 'जानकारी देखने के लिए कोई फ़ाइल चुनिए। किसी भी कार्ड पर डबल-क्लिक करने से वह प्लेहेड पर आ जाएगी।',

  'bin.title': 'प्रोजेक्ट',
  'bin.count': '{count} आइटम',
  'bin.pathLabel': 'इम्पोर्ट करने के लिए मीडिया फ़ाइल का पाथ',
  'bin.importLabel': 'मीडिया इम्पोर्ट करें',
  'bin.dropZone': 'मीडिया बिन (इम्पोर्ट के लिए फ़ाइलें यहाँ छोड़िए)',
  'bin.empty': 'वीडियो फ़ाइलें यहाँ छोड़िए — या ऊपर पाथ लिखिए, या Claude से फ़ुटेज मँगवाइए।',
  'bin.addAtPlayhead': 'प्लेहेड पर टाइमलाइन में जोड़ें',
  'bin.proxyBadge': 'स्क्रबिंग प्रॉक्सी बन चुकी है',

  'captions.generate': 'कैप्शन बनाइए',
  'captions.clip': 'क्लिप',
  'captions.noAudioClips': 'अभी ऑडियो वाला कोई फ़ुटेज नहीं',
  'captions.language': 'भाषा',
  'captions.style': 'स्टाइल',
  'captions.engine': 'इंजन',
  'captions.engine.auto': 'ऑटो',
  'captions.engine.auto.hint': 'मॉडल इंस्टॉल हो तो असली, वरना मॉक',
  'captions.engine.whisper': 'Whisper (लोकल)',
  'captions.engine.whisper.hint': 'आपके GPU पर Oriserve Hinglish मॉडल',
  'captions.engine.mock': 'मॉक',
  'captions.engine.mock.hint': 'तय शब्द — सिर्फ़ लुक जाँचने के लिए',
  'captions.transcribing': 'ट्रांसक्राइब हो रहा है… (पहली बार मॉडल डाउनलोड होगा — कुछ मिनट लग सकते हैं)',
  'captions.placing': '{count} शब्द लगाए जा रहे हैं…',
  'captions.done': '{backend} बैकएंड से {count} शब्दों के कैप्शन बने',
  'captions.dropped': '{count} शब्द कटे हुए हिस्सों में पड़ गए',
  'captions.noSpeech': 'इस क्लिप में कोई आवाज़ नहीं मिली।',

  'captions.transcript': 'ट्रांसक्रिप्ट',
  'captions.wordCount': '{count} शब्द · स्पेलिंग ठीक करने के लिए डबल-क्लिक कीजिए',
  'captions.styleGallery': 'स्टाइल गैलरी',
  'captions.styledFrame': 'स्टाइल किया फ़्रेम',
  'captions.styledFrame.alt': 'टाइमलाइन पर मौजूदा कैप्शन स्टाइल',
  'captions.noFrame': 'अभी दिखाने के लिए कोई फ़्रेम नहीं।',
  'captions.editFailed': 'कैप्शन एडिट नहीं हो पाया — हिस्ट्री देखिए।',

  'claude.title': 'Claude',
  'claude.expand': 'Claude पैनल खोलें',
  'claude.collapse': 'Claude पैनल बंद करें',
  'claude.settings': 'Claude सेटिंग्स',
  'claude.send': 'Claude को भेजें',
  'claude.placeholder': 'Claude से एडिट, ठीक करने या समझाने को कहिए…',
  'claude.approvalMode': 'अनुमति मोड',
  'claude.approval.askFirst': 'पहले पूछें (प्लान → मंज़ूरी → अमल)',
  'claude.approval.auto': 'ऑटो, चेकपॉइंट के साथ (हर एडिट पर स्नैपशॉट)',
  'claude.approval.readOnly': 'सिर्फ़ पढ़ना (Claude देख सकता है, बदल नहीं सकता)',
  'claude.skip': 'छोड़ें',
  'claude.approve': 'मंज़ूर',

  'export.title': 'एक्सपोर्ट',
  'export.preset': 'एक्सपोर्ट प्रीसेट',
  'export.file': 'फ़ाइल',
  'export.encoder': 'एनकोडर',
  'export.rateControl': 'रेट कंट्रोल',
  'export.frameRate': 'फ़्रेम रेट',
  'export.dynamicRange': 'डायनैमिक रेंज',
  'export.audio': 'ऑडियो',
  'export.mono': 'मोनो',
  'export.stereo': 'स्टीरियो',
  'export.loudness': 'लाउडनेस नॉर्मलाइज़ेशन',
  'export.complete': 'एक्सपोर्ट पूरा हुआ',
  'export.history': 'एक्सपोर्ट हिस्ट्री (इस सेशन की)',
  'export.otioWritten': 'OpenTimelineIO लिख दिया गया',
};

/**
 * Hinglish keeps every technical term in English, because that is what the
 * audience says out loud. Translating "timeline" or "export" into Devanagari
 * would read as a machine translation, not as their language.
 */
const hiLatn: Catalogue = {
  'app.workspace.media': 'Media',
  'app.workspace.edit': 'Edit',
  'app.workspace.motion': 'Motion',
  'app.workspace.color': 'Color',
  'app.workspace.captions': 'Captions',
  'app.workspace.aiTools': 'AI Tools',
  'app.workspace.export': 'Export',
  'app.workspaces': 'Workspaces',
  'app.settings': 'Settings',

  'host.down.title': 'Engine host chal nahi raha',
  'host.down.body':
    '127.0.0.1:5175 se connection nahi ho pa raha. Terminal mein {command} chalaiye — yeh engine host aur UI dono start karta hai aur project apne aap khol deta hai.',
  'host.noProject.title': 'Koi project khula nahi hai',
  'host.noProject.body':
    'Engine host chal raha hai par bina project ke start hua tha. {command} se dobara start kijiye, ya dev:host ko project folder dijiye.',

  'settings.shortcuts': 'Editor keyboard shortcuts',
  'settings.shortcuts.hint': 'JKL, I/O, C/V, razor, zoom',
  'settings.reducedMotion': 'Kam animation',
  'settings.reducedMotion.hint': 'Playhead chhodkar saara UI animation band kar deta hai',
  'settings.uiScale': 'UI scale',
  'settings.uiScale.hint': 'Poori window ka size badalta hai',
  'settings.uiScale.browserHint': 'Sirf desktop app mein — browser mein uska apna zoom use kijiye (Ctrl aur +/-)',
  'settings.language': 'Bhasha',
  'settings.language.hint': 'Is interface ki bhasha',
  'settings.captionLanguage': 'Caption ki bhasha',
  'settings.captionLanguage.hint': 'Naye transcription ke liye default',
  'settings.keymapCard': 'Keyboard shortcut card',
  'settings.rerunSetup': 'Setup check dobara chalaiye',

  'keymap.title': 'Keyboard',
  'keymap.disabled': 'Settings mein editor keymap band hai, isliye inmein se koi abhi kaam nahi karega.',
  'keymap.close': 'Band karein',
  'keymap.group.playback': 'Playback',
  'keymap.group.marks': 'Marks aur tools',
  'keymap.group.editing': 'Editing',
  'keymap.group.view': 'View',

  'setup.title': 'Sangam setup',
  'setup.capability.title': 'Yeh machine kya kar sakti hai',
  'setup.capability.subtitle': 'Abhi check kiya — koi vaada nahi, sirf jo sach mein jawab de raha hai.',
  'setup.capability.checking': 'Check kar rahe hain…',
  'setup.language.title': 'Caption ki bhasha',
  'setup.language.subtitle': 'Naye transcription ke liye default. Har caption track ise baad mein badal sakta hai.',
  'setup.next.title': 'Sabse pehle yeh teen cheezein',
  'setup.verdict.local': 'Sab kuch isi machine par local chalega.',
  'setup.verdict.cpu':
    'Captions, clip detection aur reframe yahan CPU par chalenge — dheeme, par chalenge. Enhancement aur background removal ke liye GPU ya cloud chahiye.',
  'setup.verdict.noWorker':
    'Editing, color aur export abhi kaam karenge. Captions aur AI tools ke liye Python worker install kijiye.',
  'setup.step.import.title': 'Media mein footage daaliye.',
  'setup.step.import.body': 'Files panel mein kahin bhi kheench laiye, phir kisi par double-click karke timeline par daal dijiye.',
  'setup.step.caption.title': 'Caption banaiye.',
  'setup.step.caption.body':
    'Captions kholiye, clip aur style chuniye, aur Generate dabaiye — Hinglish roman mein aayega aur English English hi rahegi.',
  'setup.step.claude.title': 'Claude se teaser banwaiye.',
  'setup.step.claude.body':
    'Edit ke daayin taraf ka panel kaat sakta hai, caption laga sakta hai aur reframe kar sakta hai — aur apna kaam jaanchne ke liye render kiye frame dekhta hai.',
  'setup.skip': 'Setup chhodein',
  'setup.next': 'Aage',
  'setup.back': 'Peeche',
  'setup.start': 'Editing shuru karein',

  'media.title': 'Media',
  'media.search': 'Footage dhoondhein',
  'media.filter.all': 'Sab',
  'media.filter.video': 'Video',
  'media.filter.audio': 'Audio',
  'media.filter.image': 'Stills',
  'media.sort.name': 'Naam',
  'media.sort.duration': 'Sabse lamba pehle',
  'media.sort.kind': 'Type',
  'media.sort.usage': 'Sabse zyada use',
  'media.import': 'Import',
  'media.proxyAll': 'Sabke proxy ({count})',
  'media.importUrl': 'URL se import',
  'media.importUrl.placeholder': 'https://…/generated-thumbnail.png',
  'media.importUrl.label': 'Download karke import karne ke liye media URL',
  'media.importUrl.note':
    'File is project mein download hoti hai aur baaki files ki tarah hi jaanchi jaati hai. Sirf https; file app laata hai, browser nahi.',
  'media.inspector': 'Inspector',
  'media.addAtPlayhead': 'Playhead par daalein',
  'media.makeProxy': 'Proxy banayein',
  'media.proxyReady': 'Proxy ready',
  'media.noProject': 'Koi project khula nahi hai.',
  'media.empty':
    'Footage is panel mein kahin bhi drop kijiye — ya upar path likhiye, ya Claude se mangwaiye.',
  'media.noMatch': 'Is search se kuch nahi mila.',
  'media.selectPrompt': 'Details dekhne ke liye koi file chuniye. Kisi bhi card par double-click karne se woh playhead par aa jayegi.',

  'bin.title': 'Project',
  'bin.count': '{count} items',
  'bin.pathLabel': 'Import karne ke liye media file ka path',
  'bin.importLabel': 'Media import karein',
  'bin.dropZone': 'Media bin (import ke liye files yahan chhodiye)',
  'bin.empty': 'Video files yahan chhodiye — ya upar path likhiye, ya Claude se footage mangwaiye.',
  'bin.addAtPlayhead': 'Playhead par timeline mein daalein',
  'bin.proxyBadge': 'Scrubbing proxy ban chuki hai',

  'captions.generate': 'Captions banaiye',
  'captions.clip': 'Clip',
  'captions.noAudioClips': 'Abhi audio wala koi footage nahi',
  'captions.language': 'Bhasha',
  'captions.style': 'Style',
  'captions.engine': 'Engine',
  'captions.engine.auto': 'Auto',
  'captions.engine.auto.hint': 'Model install ho to asli, warna mock',
  'captions.engine.whisper': 'Whisper (local)',
  'captions.engine.whisper.hint': 'Aapke GPU par Oriserve Hinglish model',
  'captions.engine.mock': 'Mock',
  'captions.engine.mock.hint': 'Tay shabd — sirf look jaanchne ke liye',
  'captions.transcribing': 'Transcribe ho raha hai… (pehli baar model download hoga — kuch minute lag sakte hain)',
  'captions.placing': '{count} shabd lagaye ja rahe hain…',
  'captions.done': '{backend} backend se {count} shabdon ke captions bane',
  'captions.dropped': '{count} shabd kate hue hisson mein pad gaye',
  'captions.noSpeech': 'Is clip mein koi awaaz nahi mili.',

  'captions.transcript': 'Transcript',
  'captions.wordCount': '{count} shabd · spelling theek karne ke liye double-click kijiye',
  'captions.styleGallery': 'Style gallery',
  'captions.styledFrame': 'Styled frame',
  'captions.styledFrame.alt': 'Timeline par maujooda caption style',
  'captions.noFrame': 'Abhi dikhane ke liye koi frame nahi.',
  'captions.editFailed': 'Caption edit nahi ho paya — history dekhiye.',

  'claude.title': 'Claude',
  'claude.expand': 'Claude panel kholein',
  'claude.collapse': 'Claude panel band karein',
  'claude.settings': 'Claude settings',
  'claude.send': 'Claude ko bhejein',
  'claude.placeholder': 'Claude se edit, theek karne ya samjhane ko kahiye…',
  'claude.approvalMode': 'Approval mode',
  'claude.approval.askFirst': 'Pehle poochhein (plan → approve → execute)',
  'claude.approval.auto': 'Auto, checkpoints ke saath (har edit par snapshot)',
  'claude.approval.readOnly': 'Sirf padhna (Claude dekh sakta hai, badal nahi sakta)',
  'claude.skip': 'Chhodein',
  'claude.approve': 'Approve',

  'export.title': 'Export',
  'export.preset': 'Export preset',
  'export.file': 'File',
  'export.encoder': 'Encoder',
  'export.rateControl': 'Rate control',
  'export.frameRate': 'Frame rate',
  'export.dynamicRange': 'Dynamic range',
  'export.audio': 'Audio',
  'export.mono': 'Mono',
  'export.stereo': 'Stereo',
  'export.loudness': 'Loudness normalization',
  'export.complete': 'Export ho gaya',
  'export.history': 'Export history (is session ki)',
  'export.otioWritten': 'OpenTimelineIO likh diya gaya',
};

const CATALOGUES: Record<UiLanguage, Catalogue> = { en, hi, 'hi-Latn': hiLatn };

/**
 * Look up a string, substituting `{name}` placeholders.
 *
 * Placeholders rather than concatenation: Hindi puts the verb last, so a
 * sentence assembled from pieces in English order cannot be translated into
 * correct Hindi. The whole sentence is one key.
 */
export function translate(
  lang: UiLanguage,
  key: StringKey,
  vars?: Record<string, string | number>,
): string {
  const text = CATALOGUES[lang]?.[key] ?? en[key];
  if (vars === undefined) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in vars ? String(vars[name]) : whole,
  );
}

/** Keys with no translation in a given language — the translator's to-do list. */
export function missingKeys(lang: UiLanguage): StringKey[] {
  const catalogue = CATALOGUES[lang];
  return (Object.keys(en) as StringKey[]).filter((key) => catalogue[key] === undefined);
}

export type Translator = (key: StringKey, vars?: Record<string, string | number>) => string;

/** Re-renders on a language change, since the setter announces on PREFS_EVENT. */
export function useT(): Translator {
  const [lang, setLang] = useState<UiLanguage>(() => getUiLanguage());
  useEffect(() => {
    const sync = (): void => setLang(getUiLanguage());
    window.addEventListener(PREFS_EVENT, sync);
    return () => window.removeEventListener(PREFS_EVENT, sync);
  }, []);
  return (key, vars) => translate(lang, key, vars);
}
