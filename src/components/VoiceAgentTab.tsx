import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  VoiceProfile,
  AgentPersonaType,
  RealEstateLeadCard,
  TaxiOrderCard,
  LiveCallLanguage,
  LiveCatalogVoice,
} from '../types/podcast';
import { LiveCallCard } from './LiveCallCard';
import { VoiceGallery3D } from './VoiceGallery3D';
import {
  PhoneCall,
  PhoneOff,
  Mic,
  MicOff,
  Bot,
  Radio,
  Volume2,
  Download,
  ShieldCheck,
  CheckCircle2,
  Zap,
  RotateCcw,
  Send,
  Building2,
  Key,
  TrendingUp,
  Copy,
  Check,
  Sparkles,
  Flame,
  ShieldAlert,
  FileText,
  CheckSquare,
  HelpCircle,
  ArrowRight,
  BadgeAlert,
  DollarSign,
  MapPin,
  Home,
  BookOpen,
  Lock,
  Play,
  Square,
  Users,
  Headphones,
  Briefcase,
  Navigation,
  Search,
  Globe,
  Loader2,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { getVoicePreviewUrl } from '../data/voicePreviews';
import { connectAudioElement } from '../utils/audioReactive';
import {
  getAudioContext,
  getLiveInputAudioContext,
  getLiveOutputAudioContext,
  closeLiveAudioContexts,
} from '../utils/audioUtils';
import { authFetch, getCurrentIdToken } from '../utils/authFetch';

interface VoiceAgentTabProps {
  voices: VoiceProfile[];
  userClonedVoiceId: string;
  lang: 'uz' | 'ru';
}

interface TranscriptLine {
  id: string;
  sender: 'user' | 'agent';
  text: string;
  timestamp: string;
}

// Helper: Convert Float32Array PCM into 16-bit linear PCM base64 string
function float32ToPcm16Base64(float32Array: Float32Array): string {
  const pcm16 = new Int16Array(float32Array.length);
  for (let i = 0; i < float32Array.length; i++) {
    const s = Math.max(-1, Math.min(1, float32Array[i]));
    pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(pcm16.buffer);
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export interface RealtimeVoiceOption {
  id: string;
  nameUz: string;
  nameRu: string;
  gender: 'male' | 'female';
  toneUz: string;
  toneRu: string;
  badgeUz: string;
  badgeRu: string;
}

export const REALTIME_VOICES: RealtimeVoiceOption[] = [
  {
    id: 'Charon',
    nameUz: 'Shohrux (Charon)',
    nameRu: 'Шохрух (Charon)',
    gender: 'male',
    toneUz: 'Toshkent ko\'chmas mulk agentligi menejeri. Xotirjam, aniq va ishbilarmon erkak ovozi.',
    toneRu: 'Менеджер агентства недвижимости Ташкента. Спокойный, чёткий и деловой мужской тембр.',
    badgeUz: 'Rieltor (Asosiy)',
    badgeRu: 'Риелтор (Основной)',
  },
  {
    id: 'Aoede',
    nameUz: 'Malika / Madina (Aoede)',
    nameRu: 'Малика / Мадина (Aoede)',
    gender: 'female',
    toneUz: 'Aniq, tabiiy va xotirjam ayol menejer ovozi (Rieltor Malika / SuperTaksi Madina).',
    toneRu: 'Чёткий, естественный и спокойный женский голос менеджера (Риелтор Малика / SuperTaksi Мадина).',
    badgeUz: 'Ayol Menejer',
    badgeRu: 'Женский Менеjer',
  },
  {
    id: 'Puck',
    nameUz: 'Otabek (Puck)',
    nameRu: 'Отабек (Puck)',
    gender: 'male',
    toneUz: 'Dinamik va tezkor erkak ovozi. Qisqa va lo\'nda javoblar uchun mos.',
    toneRu: 'Динамичный и быстрый мужской тембр для коротких диалогов.',
    badgeUz: 'Tezkor',
    badgeRu: 'Быстрый',
  },
  {
    id: 'Kore',
    nameUz: 'Aziza (Kore)',
    nameRu: 'Азиза (Kore)',
    gender: 'female',
    toneUz: 'Muloyim, xotirjam va ishonch uyg\'otuvchi ayol maslahatchi.',
    toneRu: 'Мягкий, спокойный и интеллигентный женский голос консультанта.',
    badgeUz: 'Konsultant',
    badgeRu: 'Консультант',
  },
  {
    id: 'Fenrir',
    nameUz: 'Ulug\'bek (Fenrir)',
    nameRu: 'Улугбек (Fenrir)',
    gender: 'male',
    toneUz: 'Qat\'iy, nufuzli, tajribali rahbar va biznes eksperti.',
    toneRu: 'Авторитетный, сильный голос руководителя и эксперта.',
    badgeUz: 'Biznes Ekspert',
    badgeRu: 'Бизнес-Эксперт',
  },
];

const PERSONA_TOPICS: Record<AgentPersonaType, { defaultTopicUz: string; defaultTopicRu: string; quickChips: { uz: string; ru: string }[] }> = {
  supertaxi_ivr: {
    defaultTopicUz: "Assalomu alaykum, Skverga mashina yuboring (Amir Temur xiyoboni)",
    defaultTopicRu: "Assalomu alaykum, Skverga mashina yuboring (Amir Temur xiyoboni)",
    quickChips: [
      { uz: "Assalomu alaykum, Skverga mashina yuboring", ru: "Assalomu alaykum, Skverga mashina yuboring" },
      { uz: "Chilonzor 9-kvartal, Parus oldiga bitta taksi", ru: "Chilonzor 9-kvartal, Parus oldiga bitta taksi" },
      { uz: "Yunusobod Mega Planet oldiga mashina kerak", ru: "Yunusobod Mega Planet oldiga mashina kerak" },
      { uz: "Xalqaro Aeroportga taksi yuboring", ru: "Xalqaro Aeroportga taksi yuboring" },
      { uz: "Chorsu bozori bosh bekatiga mashina kerak", ru: "Chorsu bozori bosh bekatiga mashina kerak" },
    ],
  },
  tashkent_real_estate: {
    defaultTopicUz: "Toshkentda novostroyka, ikkilamchi bozor, ijara va narxlar",
    defaultTopicRu: "Новостройки Ташкента, вторичный рынок, аренда и цены",
    quickChips: [
      { uz: "Chilonzordan arzonroq 2 xonali uy qidiryapman", ru: "Ищу 2-комнатную на Чиланзаре недорого" },
      { uz: "Mirobodda 1 m² narxi va novostroykalar", ru: "Цены за м² в Мирабадском районе" },
      { uz: "$50,000 ga investitsiya uchun qaysi tuman ma'qul?", ru: "Варианты инвестиций до $50,000" },
      { uz: "Sergelida subsidiyali ipoteka shartlari qanaqa?", ru: "Условия субсидированной ипотеки в Сергели" },
      { uz: "Kotlovandan olish va kadastr tekshirish", ru: "Покупка на стадии котлована и кадастр" },
    ],
  },
  live_cohost: {
    defaultTopicUz: "Sun'iy intellekt kelajagi va O'zbekiston IT startaplari",
    defaultTopicRu: "Будущее ИИ и IT-стартапы в Узбекистане",
    quickChips: [
      { uz: "Sun'iy intellekt kasblarni qanday o'zgartirmoqda?", ru: "Как ИИ изменит рынок профессий?" },
      { uz: "Toshkentda yashash nega qimmatlashib ketdi?", ru: "Почему в Ташкенте выросли цены на жизнь?" },
      { uz: "Podkastni qanday qilib ommalashtirish mumkin?", ru: "Как раскрутить новый подкаст?" },
      { uz: "O'zbekistonda startaplarga investitsiya jalb qilish", ru: "Привлечение инвестиций в стартапы" },
    ],
  },
  caller_in_air: {
    defaultTopicUz: "Efirga savol: Zamonaviy kasblar va chet elda ta'lim",
    defaultTopicRu: "Вопрос в эфир: Современные профессии и учеба",
    quickChips: [
      { uz: "Assalomu alaykum, sizga bitta shaxsiy savolim bor edi", ru: "Здравствуйте, у меня к вам личный вопрос" },
      { uz: "Dasturlashni o'rganishni nimadan boshlash kerak?", ru: "С чего начать изучение программирования?" },
      { uz: "Chet elga ketgan ma'qulmi yoki O'zbekistonda qolishmi?", ru: "Стоит ли уезжать или развиваться здесь?" },
    ],
  },
  exclusive_mentor: {
    defaultTopicUz: "Media biznes va shaxsiy brend strategiyasi",
    defaultTopicRu: "Медиа-бизнес и стратегия личного бренда",
    quickChips: [
      { uz: "0 dan boshlab birinchi $10,000 ga qanday chiqish mumkin?", ru: "Как выйти на первые $10,000 с нуля?" },
      { uz: "Kompaniyada jamoani qanday to'g'ri boshqarish kerak?", ru: "Как правильно выстроить сильную команду?" },
      { uz: "Shaxsiy brendni rivojlantirishdagi eng asosiy xatolar", ru: "Главные ошибки при развитии личного бренда" },
    ],
  },
  business_consultant: {
    defaultTopicUz: "Biznesni raqamlashtirish va sotuvlarni oshirish",
    defaultTopicRu: "Цифровизация бизнеса и масштабирование продаж",
    quickChips: [
      { uz: "Marketing byudjetini qanday optimallashtirish kerak?", ru: "Оптимизация маркетингового бюджета" },
      { uz: "CRM va avtomatlashtirish qachon kerak bo'ladi?", ru: "Когда внедрять CRM и автоворонки?" },
      { uz: "Franshiza orqali hududlarga kengayish yo'llari", ru: "Масштабирование через франчайзинг" },
    ],
  },
};

export const VoiceAgentTab: React.FC<VoiceAgentTabProps> = ({
  voices,
  userClonedVoiceId,
  lang,
}) => {
  const { isAuthenticated, isAdmin, requireAuth, syncCredits, logGeneration } = useAuth();
  const OWNER_DEFAULT_CLONE_ID = 'voice_17raj9ewke3g';
  const shokhrukhVoiceId =
    userClonedVoiceId && userClonedVoiceId !== 'user-replicated'
      ? userClonedVoiceId
      : OWNER_DEFAULT_CLONE_ID;

  const [selectedPersona, setSelectedPersona] = useState<AgentPersonaType>('supertaxi_ivr');
  const [callTopic, setCallTopic] = useState<string>("Assalomu alaykum, Skverga mashina yuboring (Amir Temur xiyoboni)");
  const [agentVoiceId, setAgentVoiceId] = useState<string>('Aoede');
  const [selectedCatalogVoice, setSelectedCatalogVoice] = useState<LiveCatalogVoice | null>(null);

  // Live Call Language (switchable before & during call)
  const [activeCallLang, setActiveCallLang] = useState<LiveCallLanguage>(lang);
  const activeCallLangRef = useRef<LiveCallLanguage>(lang);
  useEffect(() => {
    activeCallLangRef.current = activeCallLang;
  }, [activeCallLang]);

  const [isSwitchingLang, setIsSwitchingLang] = useState<boolean>(false);
  const [isSessionReconnecting, setIsSessionReconnecting] = useState<boolean>(false);
  const [interactionStatus, setInteractionStatus] = useState<'IDLE' | 'IN_PROGRESS'>('IDLE');

  // 3-Tier Voice Selector State (Curated / 2000+ Catalog / Owner Clones)
  const [voiceSectionTab, setVoiceSectionTab] = useState<'curated' | 'catalog' | 'cloned'>('curated');
  const [catalogVoices, setCatalogVoices] = useState<LiveCatalogVoice[]>([]);
  const [catalogLoading, setCatalogLoading] = useState<boolean>(false);
  const [catalogLoadingMore, setCatalogLoadingMore] = useState<boolean>(false);
  const [catalogUnavailable, setCatalogUnavailable] = useState<boolean>(false);
  const [catalogSearch, setCatalogSearch] = useState<string>('');
  const [catalogGender, setCatalogGender] = useState<'' | 'male' | 'female'>('');
  const [catalogLang, setCatalogLang] = useState<'' | 'uz' | 'ru' | 'en' | 'tr'>('');
  const [catalogNextToken, setCatalogNextToken] = useState<string | undefined>(undefined);
  const [tier3LiveClonedEnabled, setTier3LiveClonedEnabled] = useState<boolean>(false);
  const [canUseOwnerVoice, setCanUseOwnerVoice] = useState<boolean>(false);

  // Fetch /api/live-voices catalog & server capability flags
  const fetchVoiceCatalog = useCallback(
    async (opts?: { append?: boolean; pageToken?: string; silent?: boolean }) => {
      if (!isAuthenticated) return;
      const isAppend = Boolean(opts?.append && opts?.pageToken);
      if (!opts?.silent) {
        if (isAppend) {
          setCatalogLoadingMore(true);
        } else {
          setCatalogLoading(true);
        }
      }
      try {
        const params = new URLSearchParams();
        params.set('page_size', opts?.silent ? '12' : '36');
        if (catalogSearch.trim()) params.set('search', catalogSearch.trim());
        if (catalogGender) params.set('gender', catalogGender);
        if (catalogLang) params.set('language_code', catalogLang);
        if (isAppend && opts?.pageToken) params.set('page_token', opts.pageToken);

        const res = await authFetch(`/api/live-voices?${params.toString()}`);
        if (!res.ok) {
          if (!opts?.silent) setCatalogUnavailable(true);
          return;
        }
        const data = await res.json();
        if (typeof data.tier3LiveClonedEnabled === 'boolean') {
          setTier3LiveClonedEnabled(data.tier3LiveClonedEnabled);
        }
        if (typeof data.canUseOwnerVoice === 'boolean') {
          setCanUseOwnerVoice(data.canUseOwnerVoice);
        }
        setCatalogUnavailable(Boolean(data.catalogUnavailable));
        const incoming: LiveCatalogVoice[] = Array.isArray(data.voices) ? data.voices : [];
        if (isAppend) {
          setCatalogVoices((prev) => {
            const seen = new Set(prev.map((v) => v.id));
            return [...prev, ...incoming.filter((v) => !seen.has(v.id))];
          });
        } else if (!opts?.silent || incoming.length > 0) {
          setCatalogVoices(incoming);
        }
        setCatalogNextToken(typeof data.nextPageToken === 'string' ? data.nextPageToken : undefined);
      } catch {
        if (!opts?.silent) setCatalogUnavailable(true);
      } finally {
        if (!opts?.silent) {
          setCatalogLoading(false);
          setCatalogLoadingMore(false);
        }
      }
    },
    [isAuthenticated, catalogSearch, catalogGender, catalogLang]
  );

  // Initial lightweight capability probe on authentication
  useEffect(() => {
    if (isAuthenticated) {
      fetchVoiceCatalog({ silent: true });
    }
  }, [isAuthenticated]);

  // Debounced catalog search when Catalog tab is open
  useEffect(() => {
    if (voiceSectionTab !== 'catalog' || !isAuthenticated) return;
    const timer = setTimeout(() => {
      fetchVoiceCatalog();
    }, 300);
    return () => clearTimeout(timer);
  }, [voiceSectionTab, isAuthenticated, catalogSearch, catalogGender, catalogLang, fetchVoiceCatalog]);

  // Replicated / Custom voices: strictly hide owner's private voice_17raj9ewke3g from non-owners
  const clonedVoiceOptions = React.useMemo<VoiceProfile[]>(() => {
    const allowOwnerVoice = isAdmin || canUseOwnerVoice;
    const customList = voices.filter((v) => {
      const targetId = v.voiceId || v.id;
      const isCustom =
        v.isReplicatedVoice ||
        v.isUserCustomVoice ||
        targetId.startsWith('voice_') ||
        targetId.startsWith('voicekey_');
      if (!isCustom) return false;
      if (targetId === OWNER_DEFAULT_CLONE_ID && !allowOwnerVoice) return false;
      return true;
    });

    if (allowOwnerVoice) {
      const hasOwnerVoice = customList.some(
        (v) => v.id === shokhrukhVoiceId || v.voiceId === shokhrukhVoiceId
      );
      if (!hasOwnerVoice) {
        return [
          {
            id: shokhrukhVoiceId,
            voiceId: shokhrukhVoiceId,
            name: lang === 'ru' ? 'Шохрух (Клонированный голос)' : 'Shohrux (Klonlangan ovoz)',
            gender: 'male',
            baseVoice: 'Puck',
            timbre: 'Samimiy va jonli',
            tempo: '1.0x',
            pitchLevel: "O'rta (Bariton)",
            style:
              lang === 'ru'
                ? 'Оригинальный клонированный тембр владельца'
                : 'Muallifning maxsus klonlangan shaxsiy ovozi',
            customPersonaPrompt: 'Shaxsiy podkast va rieltor ohangi',
            isUserCustomVoice: true,
            isReplicatedVoice: true,
          },
          ...customList,
        ];
      }
    }
    return customList;
  }, [voices, shokhrukhVoiceId, lang, isAdmin, canUseOwnerVoice]);

  // Resolve active voice display metadata for LiveCallCard & WebSocket start payload
  const selectedVoiceMeta = React.useMemo<{
    label: string;
    shortName: string;
    voiceType: 'prebuilt' | 'replicated' | 'prompted';
    gender: 'male' | 'female' | '';
    isCustom: boolean;
  }>(() => {
    const curated = REALTIME_VOICES.find((v) => v.id.toLowerCase() === agentVoiceId.toLowerCase());
    if (curated) {
      const shortName =
        selectedPersona === 'supertaxi_ivr' && curated.id === 'Aoede'
          ? 'MADINA'
          : curated.id === 'Aoede'
          ? 'MALIKA'
          : curated.id === 'Charon'
          ? 'SHOHRUX'
          : curated.id === 'Kore'
          ? 'AZIZA'
          : curated.id === 'Puck'
          ? 'OTABEK'
          : curated.id === 'Fenrir'
          ? "ULUG'BEK"
          : curated.id.toUpperCase();
      return {
        label: lang === 'ru' ? curated.nameRu : curated.nameUz,
        shortName,
        voiceType: 'prebuilt',
        gender: curated.gender,
        isCustom: false,
      };
    }

    const cloned = clonedVoiceOptions.find((v) => (v.voiceId || v.id) === agentVoiceId || v.id === agentVoiceId);
    if (cloned) {
      return {
        label: cloned.name,
        shortName: cloned.name.split(' ')[0].toUpperCase(),
        voiceType: cloned.voiceType === 'prompted' ? 'prompted' : 'replicated',
        gender: cloned.gender === 'female' ? 'female' : 'male',
        isCustom: true,
      };
    }

    const catalog =
      (selectedCatalogVoice && selectedCatalogVoice.id === agentVoiceId ? selectedCatalogVoice : null) ||
      catalogVoices.find((v) => v.id === agentVoiceId);
    if (catalog) {
      const normalizedGender =
        catalog.gender?.toLowerCase() === 'female'
          ? 'female'
          : catalog.gender?.toLowerCase() === 'male'
          ? 'male'
          : '';
      return {
        label: catalog.displayName,
        shortName: catalog.displayName.split(' ')[0].toUpperCase(),
        voiceType: 'prebuilt',
        gender: normalizedGender,
        isCustom: false,
      };
    }

    const isCustomId = agentVoiceId.startsWith('voice_') || agentVoiceId.startsWith('voicekey_');
    return {
      label: agentVoiceId || 'Charon',
      shortName: (agentVoiceId || 'OPERATOR').slice(0, 10).toUpperCase(),
      voiceType: isCustomId ? 'replicated' : 'prebuilt',
      gender: '',
      isCustom: isCustomId,
    };
  }, [agentVoiceId, selectedPersona, lang, clonedVoiceOptions, selectedCatalogVoice, catalogVoices]);

  // Built-in instant voice preview (0 tokens, pre-saved)
  const [previewingVoiceId, setPreviewingVoiceId] = useState<string | null>(null);
  const voicePreviewAudioRef = useRef<HTMLAudioElement | null>(null);

  const toggleVoicePreview = (vId: string) => {
    if (previewingVoiceId === vId) {
      if (voicePreviewAudioRef.current) {
        voicePreviewAudioRef.current.pause();
        voicePreviewAudioRef.current.currentTime = 0;
      }
      setPreviewingVoiceId(null);
      return;
    }
    const cleanId = vId.toLowerCase();
    const url = getVoicePreviewUrl(cleanId) || `/api/voices/preview/${cleanId}`;
    if (!voicePreviewAudioRef.current) {
      voicePreviewAudioRef.current = new Audio(url);
    } else {
      voicePreviewAudioRef.current.src = url;
    }
    voicePreviewAudioRef.current.volume = 0.95;
    voicePreviewAudioRef.current.onended = () => setPreviewingVoiceId(null);
    voicePreviewAudioRef.current.onerror = () => setPreviewingVoiceId(null);
    voicePreviewAudioRef.current
      .play()
      .then(() => setPreviewingVoiceId(vId))
      .catch(() => setPreviewingVoiceId(null));
  };

  // Call Lifecycle: 'idle' -> 'calling' (ringing) -> 'connected' (live) -> 'ended'
  const [callStatus, setCallStatus] = useState<'idle' | 'calling' | 'connected' | 'ended'>('idle');
  const callStatusRef = useRef<'idle' | 'calling' | 'connected' | 'ended'>('idle');
  useEffect(() => {
    callStatusRef.current = callStatus;
  }, [callStatus]);
  useEffect(() => {
    if (callStatus === 'idle') {
      setActiveCallLang(lang);
    }
  }, [lang, callStatus]);
  const [callDuration, setCallDuration] = useState<number>(0);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [agentSpeaking, setAgentSpeaking] = useState<boolean>(false);
  const agentSpeakingRef = useRef<boolean>(false);
  useEffect(() => {
    agentSpeakingRef.current = agentSpeaking;
  }, [agentSpeaking]);
  const [userSpeaking, setUserSpeaking] = useState<boolean>(false);
  const [currentSubtitle, setCurrentSubtitle] = useState<string>('');
  const [transcriptLines, setTranscriptLines] = useState<TranscriptLine[]>([]);
  const [textInput, setTextInput] = useState<string>('');
  const [audioLevel, setAudioLevel] = useState<number>(0);
  const [micWarning, setMicWarning] = useState<string | null>(null);
  const [apiKeyNotice, setApiKeyNotice] = useState<string | null>(null);
  const [callErrorMessage, setCallErrorMessage] = useState<string | null>(null);
  const [isLoadingTurn, setIsLoadingTurn] = useState<boolean>(false);

  // Real Estate Interactive Lead Card
  const [reLeadCard, setReLeadCard] = useState<RealEstateLeadCard>({
    clientIntent: 'buy',
    district: 'Mirobod',
    budgetRange: '$50,000 - $80,000',
    propertyType: 'novostroyka',
    roomsCount: '2 xonali',
    urgency: 'this_month',
    paymentMethod: 'cash',
    leadTemperature: 'warm',
    keyNotes: '',
  });
  const [copiedLead, setCopiedLead] = useState<boolean>(false);
  const [activeTabSubView, setActiveTabSubView] = useState<'agent' | 'prices' | 'lead' | 'playbook' | 'summary'>('agent');

  // Top 10 Real Estate Features State
  const [guardrailAlert, setGuardrailAlert] = useState<string | null>(null);
  const [clarificationAlert, setClarificationAlert] = useState<string | null>(null);
  const [liveLeadUpdateToast, setLiveLeadUpdateToast] = useState<string | null>(null);
  const [offTopicCount, setOffTopicCount] = useState<number>(0);
  const [clarificationCount, setClarificationCount] = useState<number>(0);
  const [crmSummaryData, setCrmSummaryData] = useState<any>(null);
  const [isGeneratingSummary, setIsGeneratingSummary] = useState<boolean>(false);

  // SuperTaxi IVR Order Dispatch Card & Auto-Disconnect State
  const [taxiOrderCard, setTaxiOrderCard] = useState<TaxiOrderCard | null>(null);
  const taxiOrderConfirmedRef = useRef<boolean>(false);
  const isGreetingPlayingRef = useRef<boolean>(false);
  const autoDisconnectTimerRef = useRef<any>(null);

  // Audio & WebSocket References
  const wsRef = useRef<WebSocket | null>(null);
  const isMutedRef = useRef<boolean>(false);
  const currentAudioElemRef = useRef<HTMLAudioElement | null>(null);
  const recognitionRef = useRef<any>(null);
  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const nextPlaybackTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const callTimerRef = useRef<any>(null);
  const callSessionIdRef = useRef<string | null>(null);
  const conversationHistoryRef = useRef<TranscriptLine[]>([]);
  const interimSpeechRef = useRef<string>('');
  const speechSilenceTimerRef = useRef<any>(null);
  const restartListeningRef = useRef<() => void>(() => {});
  const [lastTurnTimingMs, setLastTurnTimingMs] = useState<number | null>(null);
  const fillerTurnCounterRef = useRef<number>(0);

  useEffect(() => {
    isMutedRef.current = isMuted;
  }, [isMuted]);

  // Keep history ref in sync
  useEffect(() => {
    conversationHistoryRef.current = transcriptLines;
  }, [transcriptLines]);

  // SuperTaxi IVR 30-second Hard Cap SLA Enforcement (never cut off while operator is speaking confirmation)
  useEffect(() => {
    if (
      selectedPersona === 'supertaxi_ivr' &&
      callStatus === 'connected' &&
      callDuration >= 30 &&
      !agentSpeakingRef.current &&
      activeSourcesRef.current.length === 0 &&
      !taxiOrderConfirmedRef.current
    ) {
      cleanupCall();
      setCallStatus('ended');
    }
  }, [selectedPersona, callStatus, callDuration]);

  // Clean up live audio contexts on unmount
  useEffect(() => {
    return () => {
      closeLiveAudioContexts().catch(() => {});
    };
  }, []);

  // Play realistic telephone ringtone using centralized WebAudio singleton
  const playRingtone = useCallback(() => {
    try {
      const ctx = getAudioContext();
      const osc1 = ctx.createOscillator();
      const osc2 = ctx.createOscillator();
      const gain = ctx.createGain();

      osc1.frequency.value = 440;
      osc2.frequency.value = 480;
      gain.gain.value = 0.04;

      osc1.connect(gain);
      osc2.connect(gain);
      gain.connect(ctx.destination);

      osc1.start();
      osc2.start();

      setTimeout(() => {
        try {
          osc1.stop();
          osc2.stop();
          osc1.disconnect();
          osc2.disconnect();
          gain.disconnect();
        } catch (e) {}
      }, 1200);
    } catch (e) {
      console.warn('Ringtone AudioContext warning:', e);
    }
  }, []);

  // Stop current audio playback
  const stopAllAudio = useCallback(() => {
    if (speechSilenceTimerRef.current) {
      clearTimeout(speechSilenceTimerRef.current);
      speechSilenceTimerRef.current = null;
    }
    isGreetingPlayingRef.current = false;
    if (currentAudioElemRef.current) {
      currentAudioElemRef.current.pause();
      currentAudioElemRef.current = null;
    }
    activeSourcesRef.current.forEach((s) => {
      try {
        s.stop();
        s.disconnect();
      } catch (e) {}
    });
    activeSourcesRef.current = [];
    if (outputAudioCtxRef.current) {
      nextPlaybackTimeRef.current = outputAudioCtxRef.current.currentTime;
    }
    agentSpeakingRef.current = false;
    setAgentSpeaking(false);
    setAudioLevel(0);
  }, []);

  // Play incoming 24kHz live audio chunk from OvozStudio Live Engine
  const playLiveAudioChunk = useCallback((base64Pcm: string) => {
    try {
      const ctx = getLiveOutputAudioContext();
      outputAudioCtxRef.current = ctx;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }

      const binary = atob(base64Pcm);
      const len = binary.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const int16 = new Int16Array(bytes.buffer);
      const float32 = new Float32Array(int16.length);
      for (let i = 0; i < int16.length; i++) {
        float32[i] = int16[i] / 32768.0;
      }

      const audioBuffer = ctx.createBuffer(1, float32.length, 24000);
      audioBuffer.copyToChannel(float32, 0);

      const source = ctx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(ctx.destination);

      const now = ctx.currentTime;
      if (nextPlaybackTimeRef.current < now) {
        nextPlaybackTimeRef.current = now;
      }
      source.start(nextPlaybackTimeRef.current);
      nextPlaybackTimeRef.current += audioBuffer.duration;

      activeSourcesRef.current.push(source);
      agentSpeakingRef.current = true;
      setAgentSpeaking(true);
      setAudioLevel(0.65);

      source.onended = () => {
        activeSourcesRef.current = activeSourcesRef.current.filter((s) => s !== source);
        if (activeSourcesRef.current.length === 0) {
          agentSpeakingRef.current = false;
          setAgentSpeaking(false);
          setAudioLevel(0);
        }
      };
    } catch (err) {
      console.warn('Error playing Live audio chunk:', err);
    }
  }, []);

  // Play synthesized turn audio with natural phone cadence
  const playTurnAudio = useCallback((base64Wav: string, onEnd?: () => void) => {
    stopAllAudio();
    try {
      const audio = new Audio(`data:audio/wav;base64,${base64Wav}`);
      connectAudioElement(audio);
      currentAudioElemRef.current = audio;
      setAgentSpeaking(true);
      setAudioLevel(0.7);

      audio.onended = () => {
        setAgentSpeaking(false);
        setAudioLevel(0);
        currentAudioElemRef.current = null;
        if (onEnd) onEnd();
      };

      audio.onerror = () => {
        setAgentSpeaking(false);
        setAudioLevel(0);
        currentAudioElemRef.current = null;
        if (onEnd) onEnd();
      };

      audio.play().catch((err) => {
        console.warn('Audio play error:', err);
        setAgentSpeaking(false);
        setAudioLevel(0);
        if (onEnd) onEnd();
      });
    } catch (e) {
      console.error('Play audio error:', e);
      setAgentSpeaking(false);
      setAudioLevel(0);
    }
  }, [stopAllAudio]);

  // Execute conversational turn (Streaming 24kHz PCM + quick backchannel reaction)
  const executeNaturalTurn = useCallback(async (spokenText: string) => {
    if (!spokenText.trim() || isLoadingTurn) return;

    const turnStartMs = Date.now();
    const callLang = activeCallLangRef.current;
    setIsLoadingTurn(true);
    setUserSpeaking(false);

    const cleanSpoken = spokenText.trim();
    const userLine: TranscriptLine = {
      id: `u-${Date.now()}`,
      sender: 'user',
      text: cleanSpoken,
      timestamp: new Date().toLocaleTimeString(callLang === 'ru' ? 'ru-RU' : 'uz-UZ', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    };

    setTranscriptLines((prev) => [...prev, userLine]);

    // Play cached short backchannel reaction ("Xo'p...", "Ha...") in Cloned Voice on alternate statement turns
    const isDirectQuestion =
      cleanSpoken.includes('?') ||
      /\b(qancha|necha|qayerda|qanaqa|bormi|сколько|где|какой|какая|есть ли)\b/i.test(cleanSpoken);
    const shouldPlayQuickFiller =
      selectedPersona === 'tashkent_real_estate' &&
      !isDirectQuestion &&
      fillerTurnCounterRef.current % 2 === 0;
    fillerTurnCounterRef.current += 1;

    let fillerAudioElem: HTMLAudioElement | null = null;
    if (shouldPlayQuickFiller) {
      try {
        const fillerIdx = fillerTurnCounterRef.current % 3;
        const fillerUrl = `/api/agent/realtor-filler.wav?voice=${encodeURIComponent(agentVoiceId)}&lang=${callLang}&idx=${fillerIdx}`;
        fillerAudioElem = new Audio(fillerUrl);
        fillerAudioElem.volume = 0.9;
        fillerAudioElem.play().catch(() => {});
      } catch (e) {}
    }

    try {
      const res = await authFetch('/api/agent/call-turn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: callSessionIdRef.current || undefined,
          userText: cleanSpoken,
          conversationHistory: conversationHistoryRef.current,
          persona: selectedPersona,
          topic: callTopic,
          agentVoiceId: agentVoiceId,
          language: callLang,
          stream: true,
          playedFillerAck: shouldPlayQuickFiller,
        }),
      });

      if (!res.ok) {
        throw new Error('Call turn failed');
      }

      const contentType = res.headers.get('content-type') || '';

      // Handle NDJSON Streaming Response (24kHz PCM chunks)
      if (contentType.includes('application/x-ndjson') && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let firstAudioReceived = false;

        const handleMetaPayload = (data: any) => {
          if (typeof data.creditsRemaining === 'number') {
            syncCredits(data.creditsRemaining);
          }
          const replyText = data.replyText || '';
          setCurrentSubtitle(replyText);

          if (data.leadUpdate) {
            setReLeadCard((prev) => ({
              ...prev,
              ...(data.leadUpdate.district ? { district: data.leadUpdate.district } : {}),
              ...(data.leadUpdate.budgetRange ? { budgetRange: data.leadUpdate.budgetRange } : {}),
              ...(data.leadUpdate.clientIntent ? { clientIntent: data.leadUpdate.clientIntent } : {}),
              ...(data.leadUpdate.propertyType ? { propertyType: data.leadUpdate.propertyType } : {}),
              ...(data.leadUpdate.roomsCount ? { roomsCount: data.leadUpdate.roomsCount } : {}),
              ...(data.leadUpdate.urgency ? { urgency: data.leadUpdate.urgency } : {}),
              ...(data.leadUpdate.paymentMethod ? { paymentMethod: data.leadUpdate.paymentMethod } : {}),
              ...(data.leadUpdate.leadTemperature ? { leadTemperature: data.leadUpdate.leadTemperature } : {}),
            }));
          }

          if (data.isOffTopic) {
            setOffTopicCount((prev) => prev + 1);
            setGuardrailAlert(
              lang === 'uz'
                ? "🛡️ Guardrail faol: Begona mavzu to'xtatildi, agent suhbatni ko'chmas mulkka qaytardi"
                : '🛡️ Защита темы: оффтоп отклонён, агент вернул диалог к недвижимости'
            );
            setTimeout(() => setGuardrailAlert(null), 4500);
          }

          if (data.clarificationNeeded) {
            setClarificationCount((prev) => prev + 1);
            setClarificationAlert(
              lang === 'uz'
                ? "✨ Halol aniqlashtirish: Ovoz noaniq bo'lgani uchun agent to'qimasdan qayta so'radi"
                : '✨ Честное уточнение: агент не стал домысливать и переспросил неясный запрос'
            );
            setTimeout(() => setClarificationAlert(null), 4500);
          }

          const agentLine: TranscriptLine = {
            id: `a-${Date.now()}`,
            sender: 'agent',
            text: replyText,
            timestamp: new Date().toLocaleTimeString(lang === 'ru' ? 'ru-RU' : 'uz-UZ', {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
            }),
          };
          setTranscriptLines((prev) => [...prev, agentLine]);
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const event = JSON.parse(trimmed);
              if (event.type === 'meta') {
                handleMetaPayload(event);
              } else if (event.type === 'audioChunk' && event.audio) {
                if (!firstAudioReceived) {
                  firstAudioReceived = true;
                  const firstAudioLatency = Date.now() - turnStartMs;
                  setLastTurnTimingMs(firstAudioLatency);
                  if (fillerAudioElem) {
                    try {
                      fillerAudioElem.pause();
                    } catch (e) {}
                    fillerAudioElem = null;
                  }
                }
                playLiveAudioChunk(event.audio);
              }
            } catch (parseErr) {
              console.warn('NDJSON line parse warning:', parseErr);
            }
          }
        }

        // Wait until all queued 24kHz PCM chunks finish playing before re-enabling continuous speech recognition
        const waitStart = Date.now();
        const waitForStreamPlaybackEnd = () => {
          const ctx = outputAudioCtxRef.current;
          const remainingSec = ctx ? Math.max(0, nextPlaybackTimeRef.current - ctx.currentTime) : 0;
          const stillPlaying = activeSourcesRef.current.length > 0 || remainingSec > 0.06;
          if (stillPlaying && Date.now() - waitStart < 15000) {
            setTimeout(waitForStreamPlaybackEnd, 150);
          } else {
            restartListeningRef.current();
          }
        };
        waitForStreamPlaybackEnd();
        return;
      }

      // Fallback JSON mode
      const data = await res.json();
      setLastTurnTimingMs(Date.now() - turnStartMs);
      if (typeof data.creditsRemaining === 'number') {
        syncCredits(data.creditsRemaining);
      }
      const replyText = data.replyText || '';
      setCurrentSubtitle(replyText);

      if (data.leadUpdate) {
        setReLeadCard((prev) => ({
          ...prev,
          ...(data.leadUpdate.district ? { district: data.leadUpdate.district } : {}),
          ...(data.leadUpdate.budgetRange ? { budgetRange: data.leadUpdate.budgetRange } : {}),
          ...(data.leadUpdate.clientIntent ? { clientIntent: data.leadUpdate.clientIntent } : {}),
          ...(data.leadUpdate.propertyType ? { propertyType: data.leadUpdate.propertyType } : {}),
          ...(data.leadUpdate.roomsCount ? { roomsCount: data.leadUpdate.roomsCount } : {}),
          ...(data.leadUpdate.urgency ? { urgency: data.leadUpdate.urgency } : {}),
          ...(data.leadUpdate.paymentMethod ? { paymentMethod: data.leadUpdate.paymentMethod } : {}),
          ...(data.leadUpdate.leadTemperature ? { leadTemperature: data.leadUpdate.leadTemperature } : {}),
        }));
      }

      const agentLine: TranscriptLine = {
        id: `a-${Date.now()}`,
        sender: 'agent',
        text: replyText,
        timestamp: new Date().toLocaleTimeString(lang === 'ru' ? 'ru-RU' : 'uz-UZ', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        }),
      };
      setTranscriptLines((prev) => [...prev, agentLine]);

      if (data.audioBase64) {
        playTurnAudio(data.audioBase64, () => {
          restartListeningRef.current();
        });
      } else {
        restartListeningRef.current();
      }
    } catch (err: any) {
      console.error('Turn error:', err);
      const isExpired =
        err?.message?.includes('API key expired') ||
        err?.message?.includes('API_KEY_INVALID') ||
        err?.code === 'API_KEY_EXPIRED';
      if (isExpired) {
        setCallErrorMessage(
          isAdmin
            ? lang === 'uz'
              ? "Gemini API kaliti muddati tugagan. [Kalitni yangilash] tugmasini bosing."
              : "Срок действия Gemini API ключа истёк. Нажмите [Обновить ключ]."
            : lang === 'uz'
              ? "AI ovozli server vaqtincha texnik xizmatda. Iltimos, administratorga xabar bering."
              : "Голосовой AI-сервер временно недоступен. Пожалуйста, обратитесь к администратору."
        );
        if (isAdmin) {
          window.dispatchEvent(new CustomEvent('open-api-key-modal'));
        }
      }
      restartListeningRef.current();
    } finally {
      setIsLoadingTurn(false);
    }
  }, [isLoadingTurn, lang, selectedPersona, callTopic, agentVoiceId, playTurnAudio, playLiveAudioChunk, syncCredits]);

  // Start continuous speech recognition for customer with smart VAD silence detection
  const startContinuousListening = useCallback(() => {
    const SpeechRecognition =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

    if (!SpeechRecognition) {
      console.warn('SpeechRecognition is not supported in this browser.');
      return;
    }

    try {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch (e) {}
      }

      const rec = new SpeechRecognition();
      recognitionRef.current = rec;
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = activeCallLangRef.current === 'ru' ? 'ru-RU' : 'uz-UZ';

      rec.onstart = () => {
        console.log('Customer microphone listening...');
      };

      rec.onresult = (event: any) => {
        let currentInterim = '';
        let isFinalResult = false;
        let finalSpeech = '';

        for (let i = event.resultIndex; i < event.results.length; i++) {
          const transcript = event.results[i][0].transcript;
          if (event.results[i].isFinal) {
            isFinalResult = true;
            finalSpeech += transcript;
          } else {
            currentInterim += transcript;
          }
        }

        setUserSpeaking(true);
        setAudioLevel(0.65);

        if (currentInterim.trim()) {
          interimSpeechRef.current = currentInterim.trim();
        }

        // If browser provided final speech chunk
        if (isFinalResult && finalSpeech.trim()) {
          if (speechSilenceTimerRef.current) {
            clearTimeout(speechSilenceTimerRef.current);
            speechSilenceTimerRef.current = null;
          }
          const textToSend = (interimSpeechRef.current ? interimSpeechRef.current + ' ' : '') + finalSpeech.trim();
          interimSpeechRef.current = '';
          setUserSpeaking(false);
          try {
            rec.stop();
          } catch (e) {}
          executeNaturalTurn(textToSend.trim());
          return;
        }

        // SMART VAD: 620ms silence after speech pause triggers immediate turn!
        if (interimSpeechRef.current.trim().length >= 2) {
          if (speechSilenceTimerRef.current) {
            clearTimeout(speechSilenceTimerRef.current);
          }
          speechSilenceTimerRef.current = setTimeout(() => {
            const textToSend = interimSpeechRef.current.trim();
            if (textToSend.length >= 2) {
              interimSpeechRef.current = '';
              setUserSpeaking(false);
              try {
                rec.stop();
              } catch (e) {}
              executeNaturalTurn(textToSend);
            }
          }, 620);
        }
      };

      rec.onerror = (e: any) => {
        console.warn('SpeechRecognition error:', e?.error);
        setUserSpeaking(false);
      };

      rec.onend = () => {
        setUserSpeaking(false);
      };

      rec.start();
    } catch (err) {
      console.warn('Failed to start SpeechRecognition:', err);
    }
  }, [lang, executeNaturalTurn]);

  const restartListening = useCallback(() => {
    setTimeout(() => {
      startContinuousListening();
    }, 400);
  }, [startContinuousListening]);

  useEffect(() => {
    restartListeningRef.current = restartListening;
  }, [restartListening]);

  // Cleanup all connections
  const cleanupCall = useCallback(() => {
    if (callTimerRef.current) {
      clearInterval(callTimerRef.current);
      callTimerRef.current = null;
    }
    if (autoDisconnectTimerRef.current) {
      clearTimeout(autoDisconnectTimerRef.current);
      autoDisconnectTimerRef.current = null;
    }
    if (speechSilenceTimerRef.current) {
      clearTimeout(speechSilenceTimerRef.current);
      speechSilenceTimerRef.current = null;
    }
    if (wsRef.current) {
      try {
        wsRef.current.onclose = null;
        wsRef.current.onerror = null;
        wsRef.current.onmessage = null;
        wsRef.current.close();
      } catch (e) {}
      wsRef.current = null;
    }
    stopAllAudio();
    if (recognitionRef.current) {
      try {
        recognitionRef.current.abort();
      } catch (e) {}
      recognitionRef.current = null;
    }
    if (micProcessorRef.current) {
      micProcessorRef.current.disconnect();
      micProcessorRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((track) => track.stop());
      micStreamRef.current = null;
    }
    inputAudioCtxRef.current = null;
    callSessionIdRef.current = null;
    agentSpeakingRef.current = false;
    setAgentSpeaking(false);
    setUserSpeaking(false);
    setAudioLevel(0);
    setIsLoadingTurn(false);
    setIsSwitchingLang(false);
    setIsSessionReconnecting(false);
    setInteractionStatus('IDLE');
  }, [stopAllAudio]);

  // Start Call (Unified Live-first engine with direct TTS fallback for non-Tier-3 cloned voices)
  const handleStartCall = async () => {
    if (
      !requireAuth(
        () => {},
        lang === 'uz'
          ? "Jonli AI qo'ng'iroqni boshlash uchun tizimga kiring va hisobingizda kamida 1 kredit bo'lishiga ishonch hosil qiling."
          : 'Для запуска живого AI-звонка войдите в аккаунт и убедитесь, что на балансе есть минимум 1 кредит.'
      )
    ) {
      return;
    }

    cleanupCall();
    // Unlock 24kHz Live Output AudioContext synchronously inside user click gesture so confirmation audio never starts suspended
    try {
      const liveOutCtx = getLiveOutputAudioContext();
      outputAudioCtxRef.current = liveOutCtx;
      nextPlaybackTimeRef.current = liveOutCtx.currentTime;
    } catch (e) {}
    setMicWarning(null);
    setCallErrorMessage(null);
    setCallStatus('calling');
    playRingtone();
    setCurrentSubtitle('');
    setTranscriptLines([]);

    // 1. Graceful microphone permission request
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      micStreamRef.current = stream;
    } catch (micErr: any) {
      console.warn('Microphone permission denied or blocked:', micErr);
      setMicWarning(
        lang === 'uz'
          ? 'Mikrofon ruxsati berilmadi yoki bloklangan. Brauzer manzili qatoridagi 🔒 yoki 🎤 belgisidan ruxsat bering, yoki quyidagi tayyor tugmalar va matn orqali bemalol muloqot qiling.'
          : 'Микрофон недоступен. Разрешите доступ в строке браузера (значок 🔒 или 🎤) или общайтесь через быстрые кнопки и текстовый ввод.'
      );
    }

    // Streaming TTS Mode (for custom cloned voices when Live replicated access is not enabled)
    const startTurnBasedCall = async (quietNotice?: string) => {
      try {
        const callLang = activeCallLangRef.current;
        if (quietNotice) {
          setApiKeyNotice(quietNotice);
        }
        setLastTurnTimingMs(null);
        // Pre-warm short backchannel fillers in the background
        [0, 1].forEach((idx) => {
          fetch(
            `/api/agent/realtor-filler.wav?voice=${encodeURIComponent(agentVoiceId)}&lang=${callLang}&idx=${idx}`
          ).catch(() => {});
        });
        const res = await authFetch('/api/agent/start-call', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            persona: selectedPersona,
            topic: callTopic,
            agentVoiceId: agentVoiceId,
            language: callLang,
          }),
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          const errMsg =
            errData.error ||
            (lang === 'uz' ? "Qo'ng'iroqni boshlashda xatolik yuz berdi" : 'Не удалось начать звонок');
          throw new Error(errMsg);
        }
        const data = await res.json();
        if (data.sessionId) {
          callSessionIdRef.current = data.sessionId;
        }

        setCallStatus('connected');
        setCallDuration(0);
        if (callTimerRef.current) clearInterval(callTimerRef.current);
        callTimerRef.current = setInterval(() => {
          setCallDuration((prev) => prev + 1);
        }, 1000);

        if (data.errorNotice === 'gemini_api_key_expired' || data.isApiKeyExpired) {
          setCallErrorMessage(
            isAdmin
              ? lang === 'uz'
                ? "API kaliti muddati tugagan. Qo'ng'iroq ishlashi uchun yangi kalit kiriting."
                : 'Срок действия API ключа истёк. Введите новый ключ для работы звонка.'
              : lang === 'uz'
              ? "AI ovozli server vaqtincha texnik xizmatda. Iltimos, birozdan so'ng urinib ko'ring."
              : 'Голосовой AI-сервер временно недоступен. Пожалуйста, попробуйте позже.'
          );
          if (isAdmin) {
            window.dispatchEvent(new CustomEvent('open-api-key-modal'));
          }
        }

        if (typeof data.creditsRemaining === 'number') {
          syncCredits(data.creditsRemaining);
        }

        const greeting =
          data.greetingText ||
          (callLang === 'ru'
            ? 'Алло, здравствуйте! Слушаю вас.'
            : "Alo, assalomu alaykum! Xush ko'rdik, eshitaman sizni?");
        setCurrentSubtitle(greeting);

        setTranscriptLines([
          {
            id: `a-${Date.now()}`,
            sender: 'agent',
            text: greeting,
            timestamp: new Date().toLocaleTimeString(callLang === 'ru' ? 'ru-RU' : 'uz-UZ', {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
            }),
          },
        ]);

        if (data.audioBase64) {
          playTurnAudio(data.audioBase64, () => {
            if (micStreamRef.current) {
              startContinuousListening();
            }
          });
        } else {
          if (data.errorNotice === 'gemini_api_key_expired' || data.isApiKeyExpired) {
            setCallErrorMessage(
              isAdmin
                ? lang === 'uz'
                  ? "API kaliti muddati tugagan. Qo'ng'iroq uchun yangi kalit kiriting."
                  : 'Срок действия API ключа истёк. Введите новый ключ для звонка.'
                : lang === 'uz'
                ? "AI ovozli server vaqtincha texnik xizmatda. Iltimos, birozdan so'ng urinib ko'ring."
                : 'Голосовой AI-сервер временно недоступен. Пожалуйста, попробуйте позже.'
            );
            if (isAdmin) {
              window.dispatchEvent(new CustomEvent('open-api-key-modal'));
            }
          }
          if (micStreamRef.current) {
            startContinuousListening();
          }
        }
      } catch (err: any) {
        console.error('Call start error:', err);
        setCallStatus('idle');
        const isExpired =
          err?.message?.includes('API key expired') ||
          err?.message?.includes('API_KEY_INVALID') ||
          err?.code === 'API_KEY_EXPIRED';
        if (isExpired && isAdmin) {
          window.dispatchEvent(new CustomEvent('open-api-key-modal'));
        }
        setCallErrorMessage(
          isExpired
            ? isAdmin
              ? lang === 'uz'
                ? "API kaliti muddati tugagan. [Kalitni yangilash] tugmasini bosing."
                : 'Срок действия API ключа истёк. Нажмите [Обновить ключ].'
              : lang === 'uz'
              ? "AI ovozli server vaqtincha texnik xizmatda. Iltimos, administratorga xabar bering."
              : 'Голосовой AI-сервер временно недоступен. Пожалуйста, обратитесь к администратору.'
            : err.message || 'Call start failed'
        );
      }
    };

    // Primary Engine: Live WebSocket (/api/live-call)
    const startLiveWebSocketCall = async () => {
      try {
        const callLang = activeCallLangRef.current;
        const isSuperTaxiCall = selectedPersona === 'supertaxi_ivr';
        const isRealEstateCall = selectedPersona === 'tashkent_real_estate';
        const effectiveVoice = agentVoiceId || (isSuperTaxiCall ? 'Aoede' : 'Charon');
        const isFemaleVoice =
          selectedVoiceMeta.gender === 'female' ||
          effectiveVoice.toLowerCase() === 'aoede' ||
          effectiveVoice.toLowerCase() === 'kore' ||
          effectiveVoice.toLowerCase() === 'zephyr';
        const usePrerecordedGreeting =
          (isSuperTaxiCall && callLang === 'uz' && effectiveVoice.toLowerCase() === 'aoede') ||
          (isRealEstateCall &&
            (effectiveVoice.toLowerCase() === 'charon' || effectiveVoice.toLowerCase() === 'aoede'));
        taxiOrderConfirmedRef.current = false;

        if (isSuperTaxiCall) {
          setTaxiOrderCard({
            orderId: `ST-${Math.floor(10000 + Math.random() * 90000)}`,
            pickupLocation: '',
            callDurationSec: 0,
            estimatedCostUsd: '$0.0015',
            estimatedCostUzs: "20 so'm",
            status: 'listening',
            timestamp: new Date().toLocaleTimeString(callLang === 'ru' ? 'ru-RU' : 'uz-UZ', {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
            }),
          });
        } else {
          setTaxiOrderCard(null);
        }

        const token = await getCurrentIdToken().catch(() => null);
        const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${wsProtocol}//${window.location.host}/api/live-call${
          token ? `?token=${encodeURIComponent(token)}` : ''
        }`;

        let lastCallerSpeechAt = 0;
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;

        ws.onopen = () => {
          ws.send(
            JSON.stringify({
              type: 'start',
              persona: selectedPersona,
              topic: callTopic,
              voiceName: effectiveVoice,
              voiceType: selectedVoiceMeta.voiceType,
              voiceGender: selectedVoiceMeta.gender,
              language: callLang,
              skipInitialGreeting: usePrerecordedGreeting,
            })
          );
        };

        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data);

            if (msg.type === 'useClonedTtsMode') {
              try {
                ws.onclose = null;
                ws.onerror = null;
                ws.onmessage = null;
                ws.close();
              } catch (e) {}
              if (wsRef.current === ws) {
                wsRef.current = null;
              }
              const notice =
                lang === 'uz'
                  ? "Shaxsiy ovoz oqimli TTS rejimida ulandi."
                  : 'Персональный голос подключён в потоковом TTS-режиме.';
              startTurnBasedCall(notice);
              return;
            }

            if (msg.type === 'voiceNotice') {
              if (msg.code === 'taxi_standard_voice') {
                setApiKeyNotice(
                  lang === 'uz'
                    ? "SuperTaksi hozircha faqat standart ovoz bilan ishlaydi."
                    : 'SuperTaksi пока работает только со стандартным голосом.'
                );
                return;
              }
              setApiKeyNotice(
                lang === 'uz'
                  ? "Tanlangan shaxsiy ovozga ruxsat yo'q — standart operator ovozi ulandi."
                  : 'Доступ к выбранному приватному голосу ограничен — подключён стандартный голос оператора.'
              );
              return;
            }

            if (msg.type === 'interactionStatus') {
              setInteractionStatus(msg.status === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'IDLE');
              return;
            }

            if (msg.type === 'sessionReconnecting') {
              setIsSessionReconnecting(true);
              if (msg.reason === 'language_switch') {
                setIsSwitchingLang(true);
              }
              return;
            }

            if (msg.type === 'sessionResumed') {
              setIsSessionReconnecting(false);
              return;
            }

            if (msg.type === 'languageSwitched') {
              const nextLang: LiveCallLanguage = msg.language === 'ru' ? 'ru' : 'uz';
              setActiveCallLang(nextLang);
              activeCallLangRef.current = nextLang;
              setIsSwitchingLang(false);
              setIsSessionReconnecting(false);
              if (msg.mode === 'failed') {
                setCallErrorMessage(
                  lang === 'uz'
                    ? "Tilni almashtirib bo'lmadi, suhbat avvalgi tilda davom etadi."
                    : 'Не удалось сменить язык, разговор продолжается на прежнем.'
                );
              }
              return;
            }

            if (msg.type === 'connected') {
              setCallStatus('connected');
              setCallDuration(0);
              setIsSessionReconnecting(false);
              setIsSwitchingLang(false);
              if (callTimerRef.current) clearInterval(callTimerRef.current);
              callTimerRef.current = setInterval(() => {
                setCallDuration((prev) => prev + 1);
              }, 1000);

              if (typeof msg.creditsRemaining === 'number') {
                syncCredits(msg.creditsRemaining);
              }
              logGeneration(
                'agent_call',
                isSuperTaxiCall
                  ? 'SuperTaksi IVR Live Call'
                  : isRealEstateCall
                  ? 'Toshkent Rieltor Live Call'
                  : 'AI Live Call',
                1
              ).catch(() => {});

              // Play 0-Token Pre-Recorded WAV Greeting when matching standard voice + language
              if (usePrerecordedGreeting) {
                const realtorAgentName = isFemaleVoice
                  ? callLang === 'ru'
                    ? 'Малика'
                    : 'Malika'
                  : callLang === 'ru'
                  ? 'Шохрух'
                  : 'Shohrux';
                const greetingText = isSuperTaxiCall
                  ? 'Assalomu alaykum, SuperTaksi! Eshitaman sizni.'
                  : callLang === 'ru'
                  ? `Здравствуйте, агентство недвижимости, ${realtorAgentName}. Слушаю вас.`
                  : `Assalomu alaykum, ko'chmas mulk agentligi, ${realtorAgentName}. Eshitaman.`;

                setCurrentSubtitle(greetingText);
                setTranscriptLines([
                  {
                    id: `a-${Date.now()}`,
                    sender: 'agent',
                    text: greetingText,
                    timestamp: new Date().toLocaleTimeString(callLang === 'ru' ? 'ru-RU' : 'uz-UZ', {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    }),
                  },
                ]);

                try {
                  const greetingWavUrl = isSuperTaxiCall
                    ? '/api/agent/supertaxi-greeting.wav'
                    : `/api/agent/realtor-greeting.wav?voice=${encodeURIComponent(effectiveVoice)}&lang=${callLang}`;
                  const greetingAudio = new Audio(greetingWavUrl);
                  currentAudioElemRef.current = greetingAudio;
                  isGreetingPlayingRef.current = true;
                  agentSpeakingRef.current = true;
                  setAgentSpeaking(true);
                  setAudioLevel(0.7);

                  const releaseGreetingLock = () => {
                    isGreetingPlayingRef.current = false;
                    agentSpeakingRef.current = false;
                    setAgentSpeaking(false);
                    setAudioLevel(0);
                    currentAudioElemRef.current = null;
                  };

                  const fallbackTimer = setTimeout(releaseGreetingLock, 4000);

                  greetingAudio.onended = () => {
                    clearTimeout(fallbackTimer);
                    releaseGreetingLock();
                  };
                  greetingAudio.onerror = () => {
                    clearTimeout(fallbackTimer);
                    releaseGreetingLock();
                  };
                  greetingAudio.play().catch(() => {
                    clearTimeout(fallbackTimer);
                    releaseGreetingLock();
                  });
                } catch (wavErr) {
                  isGreetingPlayingRef.current = false;
                  agentSpeakingRef.current = false;
                  console.warn('0-token WAV greeting playback warning:', wavErr);
                }
              } else {
                isGreetingPlayingRef.current = false;
              }

              // Stream 16kHz PCM microphone input to Gemini Live WebSocket via AudioWorklet (with ScriptProcessor fallback)
              if (micStreamRef.current) {
                try {
                  const inputCtx = getLiveInputAudioContext();
                  inputAudioCtxRef.current = inputCtx;
                  if (inputCtx.state === 'suspended') {
                    inputCtx.resume().catch(() => {});
                  }
                  const source = inputCtx.createMediaStreamSource(micStreamRef.current);
                  let lastVoiceActivityAt = Date.now();
                  const silentFrame = new Float32Array(1024);

                  const processMicFrame = (inputData: Float32Array) => {
                    if (ws.readyState !== WebSocket.OPEN) return;

                    // A muted call still sends silence: Google drops a session after 120 s without audio
                    if (isMutedRef.current) {
                      ws.send(JSON.stringify({ type: 'audio', audio: float32ToPcm16Base64(silentFrame) }));
                      return;
                    }

                    // For SuperTaxi IVR only: block mic while greeting or operator confirmation is playing
                    if (
                      isSuperTaxiCall &&
                      (isGreetingPlayingRef.current ||
                        agentSpeakingRef.current ||
                        activeSourcesRef.current.length > 0)
                    ) {
                      return;
                    }

                    let sum = 0;
                    for (let i = 0; i < inputData.length; i++) {
                      sum += inputData[i] * inputData[i];
                    }
                    const rms = Math.sqrt(sum / inputData.length);
                    if (rms > 0.018) {
                      lastVoiceActivityAt = Date.now();
                      setUserSpeaking(true);
                      setAudioLevel(Math.min(1, rms * 8));
                    } else {
                      setUserSpeaking(false);
                    }

                    // Do not stream speaker echo while initial WAV greeting is playing
                    if (isGreetingPlayingRef.current) return;

                    const isWithinSpeechHangover = Date.now() - lastVoiceActivityAt <= 650;
                    const frameToSend = isSuperTaxiCall && !isWithinSpeechHangover ? silentFrame : inputData;
                    const base64Audio = float32ToPcm16Base64(frameToSend);
                    ws.send(JSON.stringify({ type: 'audio', audio: base64Audio }));
                  };

                  const attachScriptProcessorFallback = () => {
                    const processor = inputCtx.createScriptProcessor(1024, 1, 1);
                    micProcessorRef.current = processor;
                    processor.onaudioprocess = (e) => {
                      processMicFrame(e.inputBuffer.getChannelData(0));
                    };
                    source.connect(processor);
                    processor.connect(inputCtx.destination);
                  };

                  if (inputCtx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
                    const workletCode = `
                      class PcmCaptureProcessor extends AudioWorkletProcessor {
                        constructor() {
                          super();
                          this.buf = new Float32Array(1024);
                          this.offset = 0;
                        }
                        process(inputs) {
                          const ch = inputs[0] && inputs[0][0];
                          if (!ch) return true;
                          for (let i = 0; i < ch.length; i++) {
                            this.buf[this.offset++] = ch[i];
                            if (this.offset >= 1024) {
                              this.port.postMessage(this.buf.slice(0));
                              this.offset = 0;
                            }
                          }
                          return true;
                        }
                      }
                      registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
                    `;
                    const blob = new Blob([workletCode], { type: 'application/javascript' });
                    const workletUrl = URL.createObjectURL(blob);
                    inputCtx.audioWorklet
                      .addModule(workletUrl)
                      .then(() => {
                        URL.revokeObjectURL(workletUrl);
                        const workletNode = new AudioWorkletNode(inputCtx, 'pcm-capture-processor');
                        (micProcessorRef as any).current = workletNode;
                        workletNode.port.onmessage = (ev) => {
                          if (ev.data instanceof Float32Array) {
                            processMicFrame(ev.data);
                          }
                        };
                        source.connect(workletNode);
                        workletNode.connect(inputCtx.destination);
                      })
                      .catch(() => {
                        URL.revokeObjectURL(workletUrl);
                        attachScriptProcessorFallback();
                      });
                  } else {
                    attachScriptProcessorFallback();
                  }
                } catch (audioErr) {
                  console.warn('Live mic stream setup warning:', audioErr);
                }
              }
            } else if (msg.type === 'audio' && msg.audio) {
              playLiveAudioChunk(msg.audio);
            } else if (msg.type === 'leadSaved' && msg.lead) {
              const incoming = msg.lead;
              setReLeadCard((prev) => ({
                ...prev,
                ...(incoming.clientIntent ? { clientIntent: incoming.clientIntent } : {}),
                ...(incoming.district ? { district: incoming.district } : {}),
                ...(incoming.roomsCount ? { roomsCount: incoming.roomsCount } : {}),
                ...(incoming.budgetRange ? { budgetRange: incoming.budgetRange } : {}),
                ...(incoming.paymentMethod ? { paymentMethod: incoming.paymentMethod } : {}),
                ...(incoming.propertyType ? { propertyType: incoming.propertyType } : {}),
                ...(incoming.clientName ? { clientName: incoming.clientName } : {}),
                ...(incoming.preferredContactTime ? { preferredContactTime: incoming.preferredContactTime } : {}),
                ...(incoming.leadTemperature ? { leadTemperature: incoming.leadTemperature } : {}),
                ...(incoming.clientName || incoming.preferredContactTime
                  ? {
                      nextStep: `${incoming.clientName ? `${incoming.clientName} — ` : ''}${
                        incoming.preferredContactTime || (lang === 'ru' ? 'Передать агенту' : 'Agentga uzatish')
                      }`,
                    }
                  : {}),
              }));
              if (msg.finalized) {
                setLiveLeadUpdateToast(
                  lang === 'uz'
                    ? '✅ Lead-karta saqlandi (save_lead) va agentga uzatildi!'
                    : '✅ Лид-карта сохранена (save_lead) и передана агенту!'
                );
                setTimeout(() => setLiveLeadUpdateToast(null), 4000);
              }
            } else if (msg.type === 'userTranscript' && msg.text) {
              lastCallerSpeechAt = Date.now();
              setTranscriptLines((prev) => {
                const last = prev[prev.length - 1];
                if (last && last.sender === 'user' && Date.now() - Number(last.id.split('-')[1] || 0) < 4000) {
                  return [
                    ...prev.slice(0, -1),
                    { ...last, text: `${last.text} ${msg.text}`.trim() },
                  ];
                }
                return [
                  ...prev,
                  {
                    id: `u-${Date.now()}`,
                    sender: 'user',
                    text: msg.text.trim(),
                    timestamp: new Date().toLocaleTimeString('uz-UZ', {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    }),
                  },
                ];
              });
            } else if (msg.type === 'taxiOrderConfirmed' && msg.order) {
              taxiOrderConfirmedRef.current = true;
              setTaxiOrderCard((prev) => ({
                orderId: msg.order.orderId || prev?.orderId || `ST-${Math.floor(10000 + Math.random() * 90000)}`,
                pickupLocation: msg.order.pickupLocation || prev?.pickupLocation || 'Toshkent markazi',
                landmark: msg.order.landmark,
                destinationLocation: msg.order.destinationLocation,
                callDurationSec: callDuration,
                estimatedCostUsd: '$0.0015',
                estimatedCostUzs: "20 so'm",
                status: 'accepted',
                timestamp: msg.order.timestamp || new Date().toLocaleTimeString('uz-UZ'),
              }));
            } else if (msg.type === 'text' && msg.text) {
              setCurrentSubtitle(msg.text);
              setTranscriptLines((prev) => {
                const last = prev[prev.length - 1];
                if (last && last.sender === 'agent' && Date.now() - Number(last.id.split('-')[1] || 0) < 3500) {
                  return [
                    ...prev.slice(0, -1),
                    { ...last, text: `${last.text} ${msg.text}`.trim() },
                  ];
                }
                return [
                  ...prev,
                  {
                    id: `a-${Date.now()}`,
                    sender: 'agent',
                    text: msg.text,
                    timestamp: new Date().toLocaleTimeString(lang === 'ru' ? 'ru-RU' : 'uz-UZ', {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    }),
                  },
                ];
              });
            } else if (msg.type === 'turnComplete') {
              // The server sets endCall only after the caller has heard the confirmation
              if (isSuperTaxiCall && msg.endCall) {
                if (autoDisconnectTimerRef.current) clearTimeout(autoDisconnectTimerRef.current);

                const startedAt = Date.now();
                let quietSince = startedAt;
                const hangUpWhenQuiet = () => {
                  const ctx = outputAudioCtxRef.current;
                  if (ctx && ctx.state === 'suspended') {
                    ctx.resume().catch(() => {});
                  }
                  const now = Date.now();
                  const remainingSec = ctx ? Math.max(0, nextPlaybackTimeRef.current - ctx.currentTime) : 0;
                  if (activeSourcesRef.current.length > 0 || remainingSec > 0.08) quietSince = now;

                  // Leave time to correct the address, and longer once the caller has started speaking
                  const graceMs = lastCallerSpeechAt > startedAt ? 10000 : 4000;
                  if (now - quietSince >= graceMs || now - startedAt > 45000) {
                    cleanupCall();
                    setCallStatus('ended');
                    return;
                  }
                  autoDisconnectTimerRef.current = setTimeout(hangUpWhenQuiet, 250);
                };
                autoDisconnectTimerRef.current = setTimeout(hangUpWhenQuiet, 400);
              }
            } else if (msg.type === 'interrupted') {
              if (!isSuperTaxiCall) {
                stopAllAudio();
              }
            } else if (msg.type === 'apiKeyExpired') {
              cleanupCall();
              setCallStatus('idle');
              if (isAdmin) {
                setCallErrorMessage(
                  lang === 'uz'
                    ? "API kaliti muddati tugagan. Jonli aloqa ishlashi uchun yangi kalit kiriting."
                    : 'Срок действия API ключа истёк. Введите новый ключ для работы живого звонка.'
                );
                window.dispatchEvent(new CustomEvent('open-api-key-modal'));
              } else {
                setCallErrorMessage(
                  lang === 'uz'
                    ? "AI ovozli server vaqtincha texnik xizmatda. Iltimos, birozdan so'ng urinib ko'ring yoki administratorga xabar bering."
                    : 'Сервис AI-звонков временно недоступен (требуется обновление серверного ключа администратором).'
                );
              }
            } else if (msg.type === 'error') {
              setCallErrorMessage(msg.error || 'Live call error');
            } else if (msg.type === 'sessionClosed') {
              const wasConnected = callStatusRef.current === 'connected';
              cleanupCall();
              setCallStatus(wasConnected ? 'ended' : 'idle');
              setCallErrorMessage(
                wasConnected
                  ? lang === 'uz'
                    ? "Aloqa uzildi, qo'ng'iroq yakunlandi. Qayta qo'ng'iroq qilishingiz mumkin."
                    : 'Соединение прервалось, звонок завершён. Можно позвонить ещё раз.'
                  : lang === 'uz'
                  ? "Jonli aloqaga ulanib bo'lmadi. Birozdan so'ng qayta urinib ko'ring."
                  : 'Не удалось начать живой звонок. Попробуйте ещё раз чуть позже.'
              );
            }
          } catch (parseErr) {
            console.warn('WS message parse warning:', parseErr);
          }
        };

        ws.onerror = (err) => {
          console.warn('Live WebSocket error:', err);
          if (callStatusRef.current === 'calling') {
            setCallStatus('idle');
            setCallErrorMessage(
              lang === 'uz'
                ? "Jonli aloqa ulanishida xatolik yuz berdi."
                : 'Ошибка подключения голосового соединения.'
            );
          }
        };

        ws.onclose = () => {
          if (callStatusRef.current === 'calling') {
            setCallStatus('idle');
          } else if (callStatusRef.current === 'connected') {
            cleanupCall();
            setCallStatus('ended');
            setCallErrorMessage(
              lang === 'uz'
                ? "Server bilan aloqa uzildi, qo'ng'iroq yakunlandi."
                : 'Связь с сервером прервалась, звонок завершён.'
            );
          }
        };
      } catch (err: any) {
        console.error('Live WebSocket start error:', err);
        setCallStatus('idle');
        setCallErrorMessage(err.message || 'Live call start failed');
      }
    };

    // Route custom voices directly to streaming TTS when Live replicated access is off (no trial-and-fail error)
    // SuperTaksi always stays on Live: only there can the operator place an order
    const shouldRouteDirectlyToTts =
      selectedPersona !== 'supertaxi_ivr' &&
      selectedVoiceMeta.isCustom &&
      (!tier3LiveClonedEnabled || selectedVoiceMeta.voiceType === 'prompted');

    if (shouldRouteDirectlyToTts) {
      await startTurnBasedCall(
        lang === 'uz'
          ? 'Shaxsiy ovoz oqimli TTS rejimida ulandi.'
          : 'Персональный голос подключён в потоковом TTS-режиме.'
      );
    } else {
      await startLiveWebSocketCall();
    }
  };

  // Switch active call language (UZ <-> RU) before or during an active call
  const handleSwitchCallLang = useCallback(
    (nextLang: LiveCallLanguage) => {
      if (nextLang === activeCallLangRef.current && !isSwitchingLang) return;
      setActiveCallLang(nextLang);
      activeCallLangRef.current = nextLang;

      if (callStatusRef.current === 'connected') {
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          stopAllAudio();
          setIsSwitchingLang(true);
          wsRef.current.send(
            JSON.stringify({
              type: 'switchLanguage',
              language: nextLang,
              leadSnapshot: selectedPersona === 'tashkent_real_estate' ? reLeadCard : undefined,
            })
          );
        } else if (recognitionRef.current) {
          // Turn-based TTS mode: restart speech recognition with new language
          restartListeningRef.current();
        }
      }
    },
    [isSwitchingLang, stopAllAudio, selectedPersona, reLeadCard]
  );

  // End Call & Trigger AI CRM Summary
  const handleEndCall = () => {
    cleanupCall();
    setCallStatus('ended');
    if (selectedPersona === 'tashkent_real_estate' && conversationHistoryRef.current.length >= 2) {
      handleGenerateSummary();
    }
  };

  // Generate Post-Call AI CRM Summary & Dossier
  const handleGenerateSummary = async () => {
    setIsGeneratingSummary(true);
    try {
      const res = await authFetch('/api/agent/generate-summary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transcriptLines: conversationHistoryRef.current,
          leadCard: reLeadCard,
          language: lang,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        setCrmSummaryData(data);
        if (data.matchedProperties) {
          setReLeadCard((prev) => ({
            ...prev,
            callSummary: data.callSummary,
            leadTemperature: data.leadTemperature,
            matchedProperties: data.matchedProperties,
            nextStep: data.agreedNextStep,
          }));
        }
      }
    } catch (err) {
      console.error('CRM Summary error:', err);
    } finally {
      setIsGeneratingSummary(false);
    }
  };

  // Toggle Mute
  const handleToggleMute = () => {
    setIsMuted((prev) => !prev);
    if (!isMuted) {
      setUserSpeaking(false);
    }
  };

  // Interrupt agent mid-speech
  const handleInterruptAgent = () => {
    stopAllAudio();
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'interrupt' }));
    } else {
      restartListening();
    }
  };

  // Quick prompt button click
  const handleSendQuickPrompt = (text: string) => {
    if (!text.trim()) return;
    if (!taxiOrderConfirmedRef.current) {
      stopAllAudio();
    }
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      const userLine: TranscriptLine = {
        id: `u-${Date.now()}`,
        sender: 'user',
        text: text.trim(),
        timestamp: new Date().toLocaleTimeString(activeCallLangRef.current === 'ru' ? 'ru-RU' : 'uz-UZ', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        }),
      };
      setTranscriptLines((prev) => [...prev, userLine]);
      wsRef.current.send(JSON.stringify({ type: 'text', text: text.trim() }));
      return;
    }
    executeNaturalTurn(text.trim());
  };

  // Immediate send when user clicks "Finished Speaking"
  const handleManualFinishSpeaking = () => {
    if (speechSilenceTimerRef.current) {
      clearTimeout(speechSilenceTimerRef.current);
      speechSilenceTimerRef.current = null;
    }
    const textToSend = interimSpeechRef.current.trim();
    if (textToSend.length >= 2) {
      interimSpeechRef.current = '';
      setUserSpeaking(false);
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch (e) {}
      }
      executeNaturalTurn(textToSend);
    }
  };

  // Format seconds mm:ss
  const formatTime = (secs: number) => {
    const m = Math.floor(secs / 60).toString().padStart(2, '0');
    const s = Math.floor(secs % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  };

  // Copy Lead Card to Clipboard
  const handleCopyLead = () => {
    const text = `📋 TOSHKENT KO'CHMAS MULK ZAKAZI (LEAD):\n` +
      `• Maqsad: ${reLeadCard.clientIntent.toUpperCase()}\n` +
      `• Tuman: ${reLeadCard.district}\n` +
      `• Mulk turi: ${reLeadCard.propertyType}\n` +
      `• Xonalar: ${reLeadCard.roomsCount}\n` +
      `• Byudjet: ${reLeadCard.budgetRange}\n` +
      `• Muddat: ${reLeadCard.urgency}\n` +
      (reLeadCard.keyNotes ? `• Izoh: ${reLeadCard.keyNotes}\n` : '') +
      `\nOvozStudio AI Real Estate Agent orqali shakllantirildi.`;

    navigator.clipboard.writeText(text);
    setCopiedLead(true);
    setTimeout(() => setCopiedLead(false), 2000);
  };

  // Download Transcript
  const downloadTranscript = () => {
    let content = `OVOZSTUDIO AI - JONLI QO'NG'IROQ TRANSKRIPTI\n`;
    content += `Mavzu: ${callTopic}\n`;
    content += `Persona: ${selectedPersona}\n`;
    content += `Ovoz: ${agentVoiceId}\n`;
    content += `Dvigatel: OvozStudio Live Voice Engine\n`;
    content += `Sana: ${new Date().toLocaleString()}\n`;
    content += `Davomiyligi: ${formatTime(callDuration)}\n\n`;
    content += `==============================================\n\n`;

    transcriptLines.forEach((m) => {
      content += `[${m.timestamp}] ${m.sender === 'user' ? 'Siz (Foydalanuvchi)' : 'AI Agent'}:\n${m.text}\n\n`;
    });

    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `live-call-transcript-${Date.now()}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      cleanupCall();
    };
  }, [cleanupCall]);

  const personaConfig: Record<
    AgentPersonaType,
    { titleUz: string; titleRu: string; descUz: string; descRu: string; badge: string; icon: any }
  > = {
    supertaxi_ivr: {
      titleUz: "🚕 SuperTaksi IVR Dispetcheri (UZ / RU)",
      titleRu: '🚕 SuperTaksi IVR Оператор (UZ / RU)',
      descUz: "Mijozdan manzil va mo'ljalni qabul qiladi, buyurtmani tasdiqlaydi (demo) va qo'ng'iroqni avtomatik yakunlaydi.",
      descRu: 'Принимает адрес и ориентир на узбекском или русском языке, подтверждает заказ (демо) и автоматически завершает звонок.',
      badge: 'IVR • UZ / RU',
      icon: Navigation,
    },
    tashkent_real_estate: {
      titleUz: '🏢 Toshkent Rieltor-Eksperti (Shohrux / Malika)',
      titleRu: '🏢 Топ-Риелтор Ташкента (Шохрух / Малика)',
      descUz: "Toshkentda novostroyka, ikkilamchi bozor, ijara, kadastr va investitsiyalar bo'yicha jonli professional maslahatchi.",
      descRu: 'Живой эксперт по недвижимости Ташкента: аренда, покупка, новостройки, районы, кадастр и фиксация лида в CRM.',
      badge: 'Real Estate Elite',
      icon: Building2,
    },
    live_cohost: {
      titleUz: '🎙️ Jonli Hamkor-Boshlovchi',
      titleRu: '🎙️ Живой Соведущий Подкаста',
      descUz: 'Siz bilan podkast mavzusini qizg\'in muhokama qiladi, savol beradi va muloqotni boyitadi.',
      descRu: 'Обсуждает тему подкаста, задает вопросы и естественно поддерживает диалог в прямом эфире.',
      badge: 'Live Co-Host',
      icon: Radio,
    },
    caller_in_air: {
      titleUz: '🎧 Efirga Qo\'ng\'iroq Qilgan Tinglovchi',
      titleRu: '🎧 Звонок Слушателя в Эфир',
      descUz: 'Podkastingizga qiziqib qo\'ng\'iroq qilgan faol muxlis, o\'z fikrini bildiradi.',
      descRu: 'Активный слушатель, который дозванивается в прямой эфир со своим мнением и вопросом.',
      badge: 'Listener in Air',
      icon: PhoneCall,
    },
    exclusive_mentor: {
      titleUz: '👑 Eksklyuziv Podkast Mentori (VIP)',
      titleRu: '👑 VIP Ментор и Продюсер',
      descUz: 'Podkast sifatini oshirish, auditoriyani jalb qilish bo\'yicha maslahat beradi.',
      descRu: 'Советы по качеству звука, контенту, привлечению аудитории и монетизации подкаста.',
      badge: 'VIP Mentor',
      icon: Sparkles,
    },
    business_consultant: {
      titleUz: '💼 Biznes va Media Maslahatchisi',
      titleRu: '💼 Бизнес и Медиа Консультант',
      descUz: 'Podkast orqali daromad qilish, homiylar topish va audio-marketing bo\'yicha strategik yo\'lboshchi.',
      descRu: 'Стратегия заработка на подкастах, поиск спонсоров и продвижение в Узбекистане.',
      badge: 'Consultant',
      icon: Bot,
    },
  };

  const tashkentDistricts = [
    { name: 'Mirobod', price: '$1,600 - $2,500/m²', rent: '$1,000 - $2,500', desc: 'Oybek, Госпитальный, Chexov, Ts-1 (Elita, expatlar)' },
    { name: 'Yakkasaroy', price: '$1,300 - $1,850/m²', rent: '$700 - $1,500', desc: 'Shota Rustaveli, Rakat, Bobur bog\'i (Qulay markaz)' },
    { name: 'Mirzo Ulug\'bek', price: '$1,000 - $1,550/m²', rent: '$500 - $1,000', desc: 'Buyuk Ipak Yo\'li, TTZ, Qorasuv (Yashil, oilaviy)' },
    { name: 'Yunusobod', price: '$950 - $1,400/m²', rent: '$450 - $850', desc: 'Shahriston, Megaplanet, 1-19 mavzelar (Metro tarmog\'i)' },
    { name: 'Chilonzor', price: '$900 - $1,300/m²', rent: '$400 - $800', desc: 'Novza, Qatortol, 1-20 mavzelar (Xaridorgir vtorichka)' },
    { name: 'Yashnobod', price: '$850 - $1,250/m²', rent: '$400 - $750', desc: 'Parkent, Do\'stlik, Tuzel (Tez o\'sayotgan investitsiya)' },
    { name: 'Sergeli & Yangihayot', price: '$700 - $950/m²', rent: '$300 - $600', desc: 'Yangi Sergeli, metro 1-7 bekatlar (Arzon, subsidiyali)' },
  ];

  return (
    <div className="space-y-6 max-w-5xl mx-auto">
      {/* Top Banner with Dual Engine Selector */}
      <div className="border border-[rgba(22,21,17,0.14)] rounded-[22px] bg-[rgba(255,255,255,0.52)] backdrop-blur-md p-6 sm:p-7 shadow-[0_30px_50px_-30px_rgba(22,21,17,0.35)] relative overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 relative z-10">
          <div>
            <div className="flex flex-wrap items-center gap-2 mb-2">
              <span className="w-2.5 h-2.5 rounded-full bg-[#0E7C86] animate-pulse" />
              <span className="px-2.5 py-0.5 rounded-full bg-[rgba(14,124,134,0.1)] text-[#0E7C86] text-[11px] font-mono tracking-wider font-semibold border border-[#0E7C86]/30 flex items-center gap-1 uppercase">
                <Zap className="w-3 h-3 text-[#0E7C86]" />
                {selectedPersona === 'supertaxi_ivr'
                  ? 'IVR DISPETCHER • UZ / RU'
                  : 'JONLI OVOZLI OPERATOR • UZ / RU'}
              </span>
            </div>
            <h2 className="font-serif text-2xl sm:text-3xl text-[#161511] tracking-tight">
              {selectedPersona === 'supertaxi_ivr' ? (
                lang === 'uz' ? (
                  <>🚕 SuperTaksi IVR <em className="italic text-[#0E7C86]">Ovozli Dispetcheri</em></>
                ) : (
                  <>🚕 Голосовой IVR-Оператор <em className="italic text-[#0E7C86]">SuperTaksi</em></>
                )
              ) : lang === 'uz' ? (
                <>Toshkent Ko'chmas Mulki & <em className="italic text-[#0E7C86]">Ovozli Agenti</em></>
              ) : (
                <>Голосовой AI-Агент <em className="italic text-[#0E7C86]">Недвижимости Ташкента</em></>
              )}
            </h2>
            <p className="text-xs sm:text-sm text-[#5D594E] mt-1.5 max-w-2xl leading-relaxed">
              {selectedPersona === 'supertaxi_ivr'
                ? lang === 'uz'
                  ? "Mijoz manzil yoki mo'ljalni aytadi — dispetcher demo buyurtma kartasini to'ldiradi va qo'ng'iroqni avtomatik yakunlaydi. Suhbat davomida UZ/RU tilini almashtirish mumkin."
                  : 'Клиент называет адрес или ориентир — диспетчер на узбекском или русском языке заполняет карточку демо-заказа и автоматически завершает вызов.'
                : lang === 'uz'
                ? "Tabiiy ovozli telefon muloqoti: tanlangan tembr, jonli transkript, UZ/RU tilini almashtirish va avtomatik CRM lead-kartasi."
                : 'Естественный голосовой диалог по телефону: выбор голоса из каталога, живой транскрипт, переключение языка UZ/RU и автоматическая фиксация лида в CRM.'}
            </p>
          </div>

          {callStatus === 'connected' && (
            <div className="flex items-center gap-2.5 bg-[#141414] border border-[#2B2B27] px-4 py-2.5 rounded-2xl shadow-lg">
              <span className="w-3 h-3 rounded-full bg-[#0E7C86] animate-ping" />
              <div className="text-left">
                <p className="text-[10px] text-[#5CC8CF] font-mono uppercase tracking-wider font-bold">
                  {lang === 'uz' ? 'Aloqa faol' : 'На линии'}
                </p>
                <p className="text-lg font-mono font-bold text-[#EDEAE2]">{formatTime(callDuration)}</p>
              </div>
            </div>
          )}
        </div>

        {/* Global Alert Banners for Call / API Key */}
        {callErrorMessage && (
          <div className="mt-3 p-3 bg-rose-500/15 border border-rose-500/40 rounded-xl text-rose-800 text-xs flex items-center justify-between shadow-xs">
            <span className="flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0" />
              <span>{callErrorMessage}</span>
            </span>
            <div className="flex items-center gap-2 shrink-0">
              {isAdmin &&
                (callErrorMessage.toLowerCase().includes('api key') ||
                  callErrorMessage.toLowerCase().includes('kalit') ||
                  callErrorMessage.toLowerCase().includes('истёк')) && (
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new CustomEvent('open-api-key-modal'))}
                  className="btn-pill btn-solid text-[11px] py-1 px-2.5 flex items-center gap-1 cursor-pointer shadow-xs"
                >
                  <Key className="w-3 h-3" />
                  <span>{lang === 'uz' ? "Kalitni yangilash" : "Обновить ключ"}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setCallErrorMessage(null)}
                className="text-xs px-2 py-0.5 rounded hover:bg-rose-500/20 text-rose-700 cursor-pointer font-bold"
              >
                ✕
              </button>
            </div>
          </div>
        )}

        {apiKeyNotice && (
          <div className="mt-3 p-3 bg-[#0E7C86]/15 border border-[#0E7C86]/35 rounded-xl text-[#0A5A62] text-xs flex items-center justify-between shadow-xs">
            <span className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-[#0E7C86] shrink-0" />
              <span>{apiKeyNotice}</span>
            </span>
            <button
              type="button"
              onClick={() => setApiKeyNotice(null)}
              className="text-xs px-2 py-0.5 rounded hover:bg-[#0E7C86]/20 text-[#0E7C86] cursor-pointer font-bold"
            >
              ✕
            </button>
          </div>
        )}

        {/* Sub-navigation tabs */}
        {callStatus === 'idle' && (
          <div className="mt-5 pt-4 border-t border-[rgba(22,21,17,0.1)] flex flex-wrap items-center justify-between gap-3">
            {/* Quick Persona Switcher Pill right in the header */}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setSelectedPersona('supertaxi_ivr');
                  if (!selectedVoiceMeta.isCustom && !selectedCatalogVoice) {
                    setAgentVoiceId('Aoede');
                  }
                  setCallTopic("Assalomu alaykum, Skverga mashina yuboring (Amir Temur xiyoboni)");
                  setActiveTabSubView('agent');
                }}
                className={`px-3.5 py-1.5 rounded-full text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
                  selectedPersona === 'supertaxi_ivr'
                    ? 'bg-[#C98A12] text-white shadow-xs'
                    : 'bg-[#C98A12]/10 text-[#8F5F08] hover:bg-[#C98A12]/20 border border-[#C98A12]/30'
                }`}
              >
                <span>🚕 SuperTaksi IVR (UZ / RU)</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedPersona('tashkent_real_estate');
                  if (!selectedVoiceMeta.isCustom && !selectedCatalogVoice) {
                    setAgentVoiceId('Charon');
                  }
                  setCallTopic("Toshkentda novostroyka, ikkilamchi bozor, ijara va narxlar");
                }}
                className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer ${
                  selectedPersona === 'tashkent_real_estate'
                    ? 'bg-[#161511] text-white shadow-xs'
                    : 'bg-white/80 text-[#5D594E] hover:text-[#161511] border border-[rgba(22,21,17,0.14)]'
                }`}
              >
                <span>🏢 Toshkent Rieltor (Shohrux / Malika)</span>
              </button>
            </div>

            {/* Navigation Tabs */}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setActiveTabSubView('agent')}
                className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer ${
                  activeTabSubView === 'agent'
                    ? 'bg-[#0E7C86] text-white shadow-2xs'
                    : 'bg-white/80 text-[#5D594E] hover:text-[#161511] border border-[rgba(22,21,17,0.14)]'
                }`}
              >
                <PhoneCall className="w-3.5 h-3.5" />
                <span>{lang === 'uz' ? 'Qo\'ng\'iroq' : 'Звонок'}</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTabSubView('lead')}
                className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer ${
                  activeTabSubView === 'lead'
                    ? 'bg-[#0E7C86] text-white shadow-2xs'
                    : 'bg-white/80 text-[#5D594E] hover:text-[#161511] border border-[rgba(22,21,17,0.14)]'
                }`}
              >
                <Key className="w-3.5 h-3.5" />
                <span>{lang === 'uz' ? 'LPMAMA Lead-Kartasi' : 'Лид-Карта (LPMAMA)'}</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTabSubView('prices')}
                className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer ${
                  activeTabSubView === 'prices'
                    ? 'bg-[#0E7C86] text-white shadow-2xs'
                    : 'bg-white/80 text-[#5D594E] hover:text-[#161511] border border-[rgba(22,21,17,0.14)]'
                }`}
              >
                <TrendingUp className="w-3.5 h-3.5" />
                <span>{lang === 'uz' ? 'Narxlar Radari' : 'Радар Цен'}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveTabSubView('summary');
                  if (!crmSummaryData && conversationHistoryRef.current.length >= 2) {
                    handleGenerateSummary();
                  }
                }}
                className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer ${
                  activeTabSubView === 'summary'
                    ? 'bg-[#0E7C86] text-white shadow-2xs'
                    : 'bg-white/80 text-[#5D594E] hover:text-[#161511] border border-[rgba(22,21,17,0.14)]'
                }`}
              >
                <FileText className="w-3.5 h-3.5" />
                <span>{lang === 'uz' ? 'CRM Dosye & Mulklar' : 'CRM Досье & Объекты'}</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTabSubView('playbook')}
                className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer ${
                  activeTabSubView === 'playbook'
                    ? 'bg-[#0E7C86] text-white shadow-2xs'
                    : 'bg-white/80 text-[#5D594E] hover:text-[#161511] border border-[rgba(22,21,17,0.14)]'
                }`}
              >
                <BookOpen className="w-3.5 h-3.5" />
                <span>{lang === 'uz' ? 'Rieltor Skriptlari' : 'Скрипты и Инструкции'}</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ------------------------------------------------------------- */}
      {/* ALWAYS VISIBLE LIVE CALL CARD AT THE TOP OF AGENT SCREEN      */}
      {/* ------------------------------------------------------------- */}
      {(callStatus !== 'idle' || activeTabSubView === 'agent') && (
        <div className="py-1">
          <LiveCallCard
            callStatus={callStatus}
            callDuration={callDuration}
            agentSpeaking={agentSpeaking}
            userSpeaking={userSpeaking}
            currentSubtitle={currentSubtitle}
            transcriptLines={transcriptLines}
            callTopic={callTopic}
            reLeadCard={reLeadCard}
            selectedPersona={selectedPersona}
            taxiOrderCard={taxiOrderCard}
            onStartCall={handleStartCall}
            onEndCall={handleEndCall}
            onToggleMute={handleToggleMute}
            isMuted={isMuted}
            onResetCall={() => {
              setCallStatus('idle');
              setCallDuration(0);
            }}
            onGoToCRM={() => {
              setCallStatus('idle');
              setActiveTabSubView('summary');
              if (!crmSummaryData && conversationHistoryRef.current.length >= 2) {
                handleGenerateSummary();
              }
            }}
            onGoToLead={() => {
              setCallStatus('idle');
              setActiveTabSubView('lead');
            }}
            isAuthenticated={isAuthenticated}
            lang={lang}
            activeCallLang={activeCallLang}
            onSwitchCallLang={handleSwitchCallLang}
            isSwitchingLang={isSwitchingLang}
            isSessionReconnecting={isSessionReconnecting}
            interactionStatus={interactionStatus}
            agentVoiceName={selectedVoiceMeta.shortName}
            selectedVoiceLabel={selectedVoiceMeta.label}
            onSendText={handleSendQuickPrompt}
            micWarning={micWarning}
            apiKeyNotice={apiKeyNotice}
            callErrorMessage={callErrorMessage}
            onDismissNotice={() => {
              setApiKeyNotice(null);
              setCallErrorMessage(null);
            }}
            lastTurnTimingMs={lastTurnTimingMs}
          />
        </div>
      )}

      {/* Old legacy screen disabled */}
      {false && (
        <div className="hidden">
          {/* Background Ambient Glow */}
          <div
            className={`absolute inset-0 bg-radial transition-all duration-700 pointer-events-none ${
              agentSpeaking
                ? 'from-[#0E7C86]/25 via-transparent to-transparent'
                : userSpeaking
                ? 'from-[#5CC8CF]/20 via-transparent to-transparent'
                : 'from-white/5 via-transparent to-transparent'
            }`}
          />

          {/* Top Status */}
          <div className="flex items-center gap-2 relative z-10">
            <span
              className={`w-3 h-3 rounded-full ${
                callStatus === 'calling' ? 'bg-[#C98A12] animate-ping' : 'bg-[#5CC8CF] animate-pulse'
              }`}
            />
            <span className="text-xs sm:text-sm font-bold text-[#EDEAE2] font-mono tracking-wider">
              {callStatus === 'calling'
                ? lang === 'uz'
                  ? 'QO\'NG\'IROQ QILINMOQDA (GO\'SHAK KO\'TARILMOQDA)...'
                  : 'ВЫЗОВ (ПОДНЯТИЕ ТРУБКИ)...'
                : `● JONLI ALOQA • ${formatTime(callDuration)}`}
            </span>
          </div>

          {/* Microphone Warning Banner if blocked */}
          {micWarning && (
            <div className="w-full max-w-xl bg-[rgba(196,85,45,0.15)] border border-[#C4552D]/50 rounded-2xl p-3 text-xs text-[#EDEAE2] flex items-start gap-2.5 text-left relative z-10 shadow-lg">
              <span className="text-base leading-none">⚠️</span>
              <div className="flex-1">
                <p className="font-bold text-[#C4552D]">
                  {lang === 'uz' ? 'Mikrofon ruxsati berilmadi' : 'Микрофон недоступен'}
                </p>
                <p className="text-[11px] text-[#EDEAE2]/90 mt-0.5 leading-relaxed">{micWarning}</p>
              </div>
            </div>
          )}

          {/* Central Pulsating Voice Orb / Avatar */}
          <div className="relative z-10 my-4 flex items-center justify-center">
            <div
              className={`absolute rounded-full transition-all duration-200 pointer-events-none ${
                agentSpeaking
                  ? 'w-48 h-48 sm:w-64 sm:h-64 bg-[#0E7C86]/20 border border-[#0E7C86]/40 animate-ping'
                  : userSpeaking
                  ? 'w-48 h-48 sm:w-64 sm:h-64 bg-[#5CC8CF]/20 border border-[#5CC8CF]/40 animate-ping'
                  : 'w-36 h-36 bg-[#1D1D1B]'
              }`}
            />
            <div
              className={`absolute rounded-full transition-transform duration-150 pointer-events-none ${
                agentSpeaking
                  ? 'w-40 h-40 sm:w-52 sm:h-52 bg-gradient-to-r from-[#0E7C86]/30 to-[#5CC8CF]/30 border border-[#5CC8CF]/50 scale-110 shadow-[0_0_50px_rgba(14,124,134,0.4)]'
                  : userSpeaking
                  ? 'w-40 h-40 sm:w-52 sm:h-52 bg-gradient-to-r from-[#0A5A62]/30 to-[#0E7C86]/30 border border-[#0E7C86]/50 scale-110 shadow-[0_0_50px_rgba(14,124,134,0.4)]'
                  : 'w-32 h-32 bg-[#1D1D1B] border border-[#2B2B27]'
              }`}
              style={{
                transform: `scale(${1 + audioLevel * 0.4})`,
              }}
            />

            {/* Central Circle */}
            <div className="w-28 h-28 sm:w-36 sm:h-36 rounded-full bg-gradient-to-tr from-[#0E0E0D] via-[#141414] to-[#1D1D1B] border-2 border-[#0E7C86] flex flex-col items-center justify-center shadow-2xl relative z-10">
              {selectedPersona === 'tashkent_real_estate' ? (
                <Building2 className={`w-10 h-10 sm:w-12 sm:h-12 transition-colors ${
                  agentSpeaking ? 'text-[#5CC8CF] animate-bounce' : userSpeaking ? 'text-[#0E7C86]' : 'text-[#EDEAE2]'
                }`} />
              ) : (
                <Bot
                  className={`w-10 h-10 sm:w-12 sm:h-12 transition-colors ${
                    agentSpeaking ? 'text-[#5CC8CF] animate-bounce' : userSpeaking ? 'text-[#0E7C86]' : 'text-[#7D7A70]'
                  }`}
                />
              )}
              <span className="text-[10px] font-bold text-[#EDEAE2] mt-1 uppercase tracking-wider font-mono">
                {agentVoiceId === shokhrukhVoiceId
                  ? 'SHOHRUX'
                  : agentVoiceId === 'Aoede'
                  ? 'MADINA'
                  : agentVoiceId === 'Charon'
                  ? 'JASUR'
                  : agentVoiceId === 'Puck'
                  ? 'OTABEK'
                  : agentVoiceId === 'Kore'
                  ? 'AZIZA'
                  : agentVoiceId === 'Fenrir'
                  ? "ULUG'BEK"
                  : agentVoiceId}
              </span>
            </div>
          </div>

          {/* Caller Details & Current Live Status */}
          <div className="space-y-2 relative z-10 max-w-lg">
            <h3 className="font-serif text-xl sm:text-2xl text-[#EDEAE2]">
              {personaConfig[selectedPersona].titleUz}
            </h3>
            <p className="text-xs text-[#7D7A70] line-clamp-2">
              <span className="text-[#EDEAE2] font-semibold">{lang === 'uz' ? 'Mavzu:' : 'Тема:'}</span> "{callTopic}"
            </p>

            {/* Active Guardrail & Anti-hallucination Real Estate Indicators */}
            {selectedPersona === 'tashkent_real_estate' && (
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <span className="px-2.5 py-0.5 rounded-full bg-[rgba(14,124,134,0.15)] text-[#5CC8CF] border border-[#0E7C86]/40 text-[10px] font-mono font-bold flex items-center gap-1">
                  <ShieldCheck className="w-3 h-3 text-[#5CC8CF]" />
                  <span>{lang === 'uz' ? "Faqat Ko'chmas Mulk (Guardrail)" : 'Только Недвижимость (Guardrail)'}</span>
                  {offTopicCount > 0 && (
                    <span className="bg-[#0E7C86]/30 px-1.5 py-0.2 rounded-full text-[9px]">
                      {offTopicCount} qaytarildi
                    </span>
                  )}
                </span>

                <span className="px-2.5 py-0.5 rounded-full bg-[rgba(201,138,18,0.15)] text-[#C98A12] border border-[#C98A12]/40 text-[10px] font-mono font-bold flex items-center gap-1">
                  <Sparkles className="w-3 h-3 text-[#C98A12]" />
                  <span>{lang === 'uz' ? "Halol Aniqlashtirish (Anti-hallucination)" : 'Защита от галлюцинаций'}</span>
                  {clarificationCount > 0 && (
                    <span className="bg-[#C98A12]/30 px-1.5 py-0.2 rounded-full text-[9px]">
                      {clarificationCount}
                    </span>
                  )}
                </span>

                {reLeadCard.leadTemperature && (
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-bold flex items-center gap-1 border ${
                    reLeadCard.leadTemperature === 'hot'
                      ? 'bg-[rgba(196,85,45,0.15)] text-[#C4552D] border-[#C4552D]/40'
                      : reLeadCard.leadTemperature === 'warm'
                      ? 'bg-[rgba(201,138,18,0.15)] text-[#C98A12] border-[#C98A12]/40'
                      : 'bg-[rgba(14,124,134,0.15)] text-[#5CC8CF] border-[#0E7C86]/40'
                  }`}>
                    <Flame className="w-3 h-3" />
                    <span>{reLeadCard.leadTemperature?.toUpperCase()} LEAD</span>
                  </span>
                )}
              </div>
            )}

            {/* Dynamic Flash Alert Banners */}
            {guardrailAlert && (
              <div className="w-full max-w-xl bg-[#1D1D1B] border border-[#0E7C86]/60 rounded-2xl p-2.5 text-xs text-[#5CC8CF] flex items-center gap-2 text-left shadow-lg animate-bounce">
                <ShieldAlert className="w-4 h-4 text-[#5CC8CF] flex-shrink-0" />
                <p className="font-semibold flex-1 text-[11px]">{guardrailAlert}</p>
              </div>
            )}

            {clarificationAlert && (
              <div className="w-full max-w-xl bg-[#1D1D1B] border border-[#C98A12]/50 rounded-2xl p-2.5 text-xs text-[#C98A12] flex items-center gap-2 text-left shadow-lg">
                <HelpCircle className="w-4 h-4 text-[#C98A12] flex-shrink-0" />
                <p className="font-semibold flex-1 text-[11px]">{clarificationAlert}</p>
              </div>
            )}

            {liveLeadUpdateToast && (
              <div className="w-full max-w-xl bg-[#1D1D1B] border border-[#0E7C86]/50 rounded-2xl p-2.5 text-xs text-[#5CC8CF] flex items-center gap-2 text-left shadow-lg">
                <CheckCircle2 className="w-4 h-4 text-[#5CC8CF] flex-shrink-0" />
                <p className="font-semibold flex-1 text-[11px]">{liveLeadUpdateToast}</p>
              </div>
            )}

            <div className="pt-2 flex flex-col items-center gap-2">
              <span
                className={`inline-flex items-center gap-2 px-4 py-1.5 rounded-full text-xs font-mono font-bold transition-colors ${
                  agentSpeaking
                    ? 'bg-[#0E7C86]/20 text-[#5CC8CF] border border-[#0E7C86]/40'
                    : userSpeaking
                    ? 'bg-[#5CC8CF]/20 text-[#EDEAE2] border border-[#5CC8CF]/40'
                    : isLoadingTurn
                    ? 'bg-[#C98A12]/20 text-[#C98A12] border border-[#C98A12]/40 animate-pulse'
                    : 'bg-[#1D1D1B] text-[#7D7A70] border border-[#2B2B27]'
                }`}
              >
                {agentSpeaking ? (
                  <>
                    <Volume2 className="w-3.5 h-3.5 animate-pulse text-[#5CC8CF]" />
                    <span>
                      {agentVoiceId === 'Aoede'
                        ? (lang === 'uz' ? 'Madina gapirmoqda...' : 'Мадина говорит...')
                        : agentVoiceId === 'Kore'
                        ? (lang === 'uz' ? 'Aziza gapirmoqda...' : 'Азиза говорит...')
                        : agentVoiceId === 'Charon'
                        ? (lang === 'uz' ? 'Jasur gapirmoqda...' : 'Жасур говорит...')
                        : agentVoiceId === 'Puck'
                        ? (lang === 'uz' ? 'Otabek gapirmoqda...' : 'Отабек говорит...')
                        : agentVoiceId === 'Fenrir'
                        ? (lang === 'uz' ? "Ulug'bek gapirmoqda..." : 'Улугбек говорит...')
                        : (lang === 'uz' ? 'Shohrux gapirmoqda...' : 'Шохрух говорит...')}
                    </span>
                  </>
                ) : userSpeaking ? (
                  <>
                    <Mic className="w-3.5 h-3.5 text-[#5CC8CF] animate-pulse" />
                    <span>{lang === 'uz' ? 'Siz gapiryapsiz...' : 'Вы говорите...'}</span>
                  </>
                ) : isLoadingTurn ? (
                  <>
                    <Zap className="w-3.5 h-3.5 text-[#C98A12] animate-bounce" />
                    <span>{lang === 'uz' ? '⚡ Javob tayyorlanmoqda (~1 soniya)...' : '⚡ Ответ готовится (~1 сек)...'}</span>
                  </>
                ) : (
                  <>
                    <Radio className="w-3.5 h-3.5 text-[#5CC8CF] animate-pulse" />
                    <span>{lang === 'uz' ? '🎙️ Sizni tinglayapman — bemalol gapiring!' : '🎙️ Слушаю вас — говорите свободно!'}</span>
                  </>
                )}
              </span>

              {/* Instant finish button while user is speaking */}
              {userSpeaking && (
                <button
                  type="button"
                  onClick={handleManualFinishSpeaking}
                  className="px-4 py-1.5 bg-[#0E7C86] hover:bg-[#0A5A62] text-white rounded-full text-[11px] font-mono font-bold shadow-lg flex items-center gap-1.5 cursor-pointer animate-pulse transition-all"
                >
                  <Zap className="w-3 h-3 fill-current text-[#5CC8CF]" />
                  <span>{lang === 'uz' ? '⚡ Gapirib bo\'ldim (Javob olish)' : '⚡ Закончил говорить (Ответить)'}</span>
                </button>
              )}
            </div>
          </div>

          {/* Quick Voice Prompt & Objection Handling Chips */}
          {selectedPersona === 'tashkent_real_estate' && (
            <div className="w-full max-w-xl relative z-10 pt-1 space-y-2">
              <div className="flex items-center justify-between text-[11px] text-[#7D7A70]">
                <span className="font-medium">
                  {lang === 'uz' ? 'Tezkor savollar va e\'tirozlar testi:' : 'Быстрые вопросы и проверка отработки возражений:'}
                </span>
                <span className="text-[10px] text-[#5CC8CF] font-mono">Bosing yoki mikrofonga ayting</span>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-1.5">
                {[
                  { text: 'Chilonzorda arzonroq 2 xonali uy bormi?', label: '🏢 Chilonzor 2x' },
                  { text: 'Mirobodda 1 m² narxi qancha?', label: '📍 Mirobod m²' },
                  { text: 'Juda qimmat, arzonroq variant bormi?', label: '⚠️ E\'tiroz: Qimmat' },
                  { text: 'Narxlar tushishini kutyapman, shoshilmayman', label: '⏳ E\'tiroz: Kutyapman' },
                  { text: 'O\'zim rieltorsiz sotib olaman, komissiya to\'lamayman', label: '🤝 E\'tiroz: O\'zim olaman' },
                  { text: 'Subsidiyali ipoteka shartlari qanaqa?', label: '🏦 Ipoteka/Subsidiya' },
                  { text: 'Toshkentda ertaga ob-havo qanday bo\'ladi?', label: '🛡️ Test: Offtop mavzu' },
                  { text: 'Hm... anavi... haligi tuman bor-ku...', label: '✨ Test: Noaniq talaffuz' },
                ].map((item) => (
                  <button
                    key={item.text}
                    type="button"
                    onClick={() => handleSendQuickPrompt(item.text)}
                    className="px-2.5 py-1 bg-[#1D1D1B] hover:bg-[#2B2B27] border border-[#2B2B27] text-[11px] text-[#EDEAE2] rounded-full transition-colors cursor-pointer flex items-center gap-1"
                    title={item.text}
                  >
                    <span>{item.label}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Live Subtitles Strip */}
          <div className="w-full max-w-xl bg-[#0E0E0D] border border-[#2B2B27] rounded-2xl p-4 text-center min-h-[64px] flex items-center justify-center relative z-10 shadow-inner">
            <p className="text-xs sm:text-sm text-[#EDEAE2] italic font-medium leading-relaxed">
              {currentSubtitle ? (
                `"${currentSubtitle}"`
              ) : (
                <span className="text-[#7D7A70] text-xs not-italic">
                  {lang === 'uz'
                    ? 'Mikrofonga erkin gapiring, Shohrux sizni eshitadi...'
                    : 'Говорите в микрофон, Шохрух слушает вас в реальном времени...'}
                </span>
              )}
            </p>
          </div>

          {/* Call Controls Bar */}
          <div className="flex items-center justify-center gap-4 sm:gap-6 pt-4 relative z-10">
            {/* Mute Button */}
            <button
              type="button"
              onClick={handleToggleMute}
              className={`w-14 h-14 rounded-full flex flex-col items-center justify-center transition-all cursor-pointer shadow-lg ${
                isMuted
                  ? 'bg-[#C98A12]/20 border-2 border-[#C98A12] text-[#C98A12]'
                  : 'bg-[#1D1D1B] hover:bg-[#2B2B27] border border-[#2B2B27] text-[#EDEAE2]'
              }`}
              title={isMuted ? 'Mikrofonni yoqish' : 'Mikrofonni o\'chirish'}
            >
              {isMuted ? <MicOff className="w-6 h-6" /> : <Mic className="w-6 h-6" />}
              <span className="text-[9px] font-mono font-bold mt-0.5">{isMuted ? 'Muted' : 'Mic'}</span>
            </button>

            {/* End Call Button (Big Red) */}
            <button
              type="button"
              onClick={handleEndCall}
              className="w-18 h-18 rounded-full bg-[#C4552D] hover:bg-[#b04823] text-white flex flex-col items-center justify-center shadow-xl hover:scale-105 active:scale-95 transition-all cursor-pointer border-2 border-[#C4552D]/80"
              title="Qo'ng'iroqni tugatish"
            >
              <PhoneOff className="w-8 h-8" />
              <span className="text-[10px] font-mono font-bold uppercase tracking-wider mt-0.5">
                {lang === 'uz' ? 'Tugatish' : 'Сброс'}
              </span>
            </button>

            {/* Interrupt Button */}
            <button
              type="button"
              onClick={handleInterruptAgent}
              disabled={!agentSpeaking}
              className={`w-14 h-14 rounded-full flex flex-col items-center justify-center transition-all cursor-pointer shadow-lg ${
                agentSpeaking
                  ? 'bg-[#0E7C86] hover:bg-[#0A5A62] text-white shadow-[#0E7C86]/30 animate-pulse'
                  : 'bg-[#1D1D1B]/50 border border-[#2B2B27] text-[#7D7A70] cursor-not-allowed'
              }`}
              title="Agent gapini to'xtatish"
            >
              <Zap className="w-6 h-6" />
              <span className="text-[9px] font-mono font-bold mt-0.5">{lang === 'uz' ? 'To\'xtatish' : 'Перебить'}</span>
            </button>
          </div>

          {/* Quick Text Input Fallback (Optional) */}
          <div className="w-full max-w-md pt-2 relative z-10">
            <div className="flex items-center gap-2 bg-[#1D1D1B] border border-[#2B2B27] rounded-full px-4 py-2">
              <input
                type="text"
                value={textInput}
                onChange={(e) => setTextInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    handleSendQuickPrompt(textInput);
                    setTextInput('');
                  }
                }}
                placeholder={lang === 'uz' ? 'Yoki savolingizni yozib yuboring...' : 'Или напишите вопрос текстом...'}
                className="flex-1 bg-transparent text-xs text-[#EDEAE2] focus:outline-none"
              />
              <button
                type="button"
                onClick={() => {
                  handleSendQuickPrompt(textInput);
                  setTextInput('');
                }}
                disabled={!textInput.trim()}
                className="p-1.5 text-[#5CC8CF] hover:text-[#EDEAE2] disabled:text-[#7D7A70] cursor-pointer"
              >
                <Send className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      )}



      {/* STATE 3: PRE-CALL CONFIGURATION & DIAL SCREEN (IDLE) */}
      {callStatus === 'idle' && (
        <>
          {activeTabSubView === 'prices' && (
            <div className="bg-white border border-[rgba(22,21,17,0.14)] rounded-[22px] p-6 sm:p-7 space-y-5 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="font-serif text-xl sm:text-2xl text-[#161511] flex items-center gap-2">
                    <TrendingUp className="w-5 h-5 text-[#0E7C86]" />
                    <span>{lang === 'uz' ? <>Toshkent Ko'chmas Mulki <em className="italic text-[#0E7C86]">Narxlar Radari</em></> : <>Радар Цен на <em className="italic text-[#0E7C86]">Недвижимость Ташкента</em></>}</span>
                  </h3>
                  <p className="text-xs text-[#5D594E] mt-1">
                    {lang === 'uz'
                      ? 'AI Rieltor ushbu narxlar va bozor realligidan kelib chiqib aniq maslahat beradi.'
                      : 'AI Риелтор опирается на актуальные рыночные цены за м² и ставки аренды.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTabSubView('agent')}
                  className="btn-pill btn-solid text-xs py-2 px-4 cursor-pointer"
                >
                  📞 Qo'ng'iroqqa o'tish
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                {tashkentDistricts.map((d) => (
                  <div key={d.name} className="p-4 rounded-xl bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.1)] space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-sm text-[#161511]">{d.name}</span>
                      <span className="px-2.5 py-0.5 rounded-full bg-[rgba(14,124,134,0.1)] text-[#0E7C86] text-[11px] font-mono font-bold border border-[#0E7C86]/30">
                        {d.price}
                      </span>
                    </div>
                    <p className="text-[11px] text-[#5D594E] leading-relaxed">{d.desc}</p>
                    <div className="text-[11px] text-[#0A5A62] font-medium pt-1 border-t border-[rgba(22,21,17,0.06)]">
                      🔑 Ijara daromadi: <span className="text-[#161511] font-mono font-bold">{d.rent}/oy</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {activeTabSubView === 'lead' && (
            <div className="bg-white border border-[rgba(22,21,17,0.14)] rounded-[22px] p-6 sm:p-7 space-y-5 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="font-serif text-xl sm:text-2xl text-[#161511] flex items-center gap-2">
                    <Key className="w-5 h-5 text-[#C98A12]" />
                    <span>{lang === 'uz' ? <>LPMAMA Metodologiyasi & <em className="italic text-[#0E7C86]">Lead-Kartasi</em></> : <>Лид-Карта по Методологии <em className="italic text-[#0E7C86]">LPMAMA</em></>}</span>
                  </h3>
                  <p className="text-xs text-[#5D594E] mt-1">
                    {lang === 'uz'
                      ? 'AI-qo\'ng\'iroq paytida avtomatik to\'ldiriladi yoki parametrlarni qo\'lda moslashtiring.'
                      : 'Автоматически заполняется во время звонка или настраивается вручную.'}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleCopyLead}
                    className="btn-pill btn-solid text-xs py-2 px-4 flex items-center gap-1.5"
                  >
                    {copiedLead ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4 text-[#5CC8CF]" />}
                    <span>{copiedLead ? 'Nusxalandi!' : 'Telegramga Nusxalash'}</span>
                  </button>
                </div>
              </div>

              {/* LPMAMA 6-Pillar Checklist */}
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
                {[
                  { tag: 'L', name: 'Location', desc: reLeadCard.district || 'Belgilanmagan', ok: !!reLeadCard.district },
                  { tag: 'P', name: 'Price', desc: reLeadCard.budgetRange || 'Aniqlanmagan', ok: !!reLeadCard.budgetRange },
                  { tag: 'M', name: 'Motivation', desc: reLeadCard.clientIntent ? reLeadCard.clientIntent.toUpperCase() : 'Noma\'lum', ok: !!reLeadCard.clientIntent },
                  { tag: 'A', name: 'Agent', desc: 'Eksklyuziv Shohrux', ok: true },
                  { tag: 'M', name: 'Mortgage', desc: reLeadCard.paymentMethod || 'Naqd/Ipoteka', ok: !!reLeadCard.paymentMethod },
                  { tag: 'A', name: 'Appointment', desc: reLeadCard.nextStep || 'Ko\'rik tayinlash', ok: !!reLeadCard.nextStep },
                ].map((item, idx) => (
                  <div key={idx} className="p-3 bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.1)] rounded-xl space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="w-5 h-5 rounded-full bg-[rgba(14,124,134,0.1)] text-[#0E7C86] text-xs font-mono font-bold flex items-center justify-center">
                        {item.tag}
                      </span>
                      {item.ok ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-[#0E7C86]" />
                      ) : (
                        <BadgeAlert className="w-3.5 h-3.5 text-[#C98A12]" />
                      )}
                    </div>
                    <p className="text-[10px] font-mono text-[#5D594E] uppercase font-bold">{item.name}</p>
                    <p className="text-xs text-[#161511] font-semibold truncate">{item.desc}</p>
                  </div>
                ))}
              </div>

              {/* Form Controls */}
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 pt-2">
                <div>
                  <label className="text-[11px] font-mono uppercase tracking-wider text-[#5D594E] block mb-1">Maqsad (Intent):</label>
                  <select
                    value={reLeadCard.clientIntent}
                    onChange={(e) => setReLeadCard({ ...reLeadCard, clientIntent: e.target.value as any })}
                    className="w-full bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.14)] rounded-xl px-3 py-2 text-xs text-[#161511] focus:outline-none focus:border-[#0E7C86]"
                  >
                    <option value="buy">Sotib olish (Kuplya)</option>
                    <option value="rent">Ijara (Arenda)</option>
                    <option value="invest">Investitsiya (Flipping/ROI)</option>
                    <option value="sell">Sotish (Prodaja)</option>
                  </select>
                </div>

                <div>
                  <label className="text-[11px] font-mono uppercase tracking-wider text-[#5D594E] block mb-1">Tuman (Location):</label>
                  <select
                    value={reLeadCard.district}
                    onChange={(e) => setReLeadCard({ ...reLeadCard, district: e.target.value })}
                    className="w-full bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.14)] rounded-xl px-3 py-2 text-xs text-[#161511] focus:outline-none focus:border-[#0E7C86]"
                  >
                    {tashkentDistricts.map((d) => (
                      <option key={d.name} value={d.name}>{d.name}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="text-[11px] font-mono uppercase tracking-wider text-[#5D594E] block mb-1">Byudjet (Price):</label>
                  <input
                    type="text"
                    value={reLeadCard.budgetRange}
                    onChange={(e) => setReLeadCard({ ...reLeadCard, budgetRange: e.target.value })}
                    placeholder="$50,000 - $80,000"
                    className="w-full bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.14)] rounded-xl px-3 py-2 text-xs text-[#161511] focus:outline-none focus:border-[#0E7C86]"
                  />
                </div>

                <div>
                  <label className="text-[11px] font-mono uppercase tracking-wider text-[#5D594E] block mb-1">To'lov usuli (Payment):</label>
                  <select
                    value={reLeadCard.paymentMethod || 'cash'}
                    onChange={(e) => setReLeadCard({ ...reLeadCard, paymentMethod: e.target.value as any })}
                    className="w-full bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.14)] rounded-xl px-3 py-2 text-xs text-[#161511] focus:outline-none focus:border-[#0E7C86]"
                  >
                    <option value="cash">100% Naqd to'lov</option>
                    <option value="mortgage">Bank ipotekasi (17-18%)</option>
                    <option value="installments">0% Bo'lib to'lash (Rassrochka)</option>
                  </select>
                </div>
              </div>

              {/* Temperature & Urgency */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-[11px] font-mono uppercase tracking-wider text-[#5D594E] block mb-1">Mijoz Harorati (Temperature):</label>
                  <div className="grid grid-cols-3 gap-2">
                    {(['hot', 'warm', 'cold'] as const).map((temp) => (
                      <button
                        key={temp}
                        type="button"
                        onClick={() => setReLeadCard({ ...reLeadCard, leadTemperature: temp })}
                        className={`py-2 px-3 rounded-full border text-xs font-bold capitalize transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                          reLeadCard.leadTemperature === temp
                            ? temp === 'hot'
                              ? 'bg-[rgba(196,85,45,0.12)] border-[#C4552D] text-[#C4552D]'
                              : temp === 'warm'
                              ? 'bg-[rgba(201,138,18,0.12)] border-[#C98A12] text-[#C98A12]'
                              : 'bg-[rgba(14,124,134,0.12)] border-[#0E7C86] text-[#0E7C86]'
                            : 'bg-white border-[rgba(22,21,17,0.14)] text-[#5D594E] hover:border-[#161511]'
                        }`}
                      >
                        <Flame className="w-3.5 h-3.5" />
                        <span>{temp}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="text-[11px] font-mono uppercase tracking-wider text-[#5D594E] block mb-1">Keyingi Qadam (Next Action):</label>
                  <input
                    type="text"
                    value={reLeadCard.nextStep || 'Ertaga soat 15:00 da ob\'ekt ko\'rigi'}
                    onChange={(e) => setReLeadCard({ ...reLeadCard, nextStep: e.target.value })}
                    className="w-full bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.14)] rounded-xl px-3 py-2 text-xs text-[#161511] focus:outline-none focus:border-[#0E7C86]"
                  />
                </div>
              </div>

              {/* Formatted Lead Text Preview */}
              <div className="p-4 bg-[#F4F1EA]/80 rounded-xl border border-[rgba(22,21,17,0.14)] font-mono text-xs text-[#161511] space-y-1.5 shadow-2xs">
                <div className="flex items-center justify-between text-[#0E7C86] font-bold">
                  <span>📋 Telegram & CRM Tayyor Shakli:</span>
                  <span className="text-[10px] text-[#5D594E] font-mono">1 Click Copy</span>
                </div>
                <p>• <b>Harorat:</b> {reLeadCard.leadTemperature ? reLeadCard.leadTemperature.toUpperCase() : 'WARM'} LEAD 🔥</p>
                <p>• <b>Maqsad:</b> {reLeadCard.clientIntent.toUpperCase()}</p>
                <p>• <b>Tuman:</b> {reLeadCard.district}</p>
                <p>• <b>Byudjet:</b> {reLeadCard.budgetRange}</p>
                <p>• <b>Xonalar:</b> {reLeadCard.roomsCount} • Mulk turi: {reLeadCard.propertyType}</p>
                <p>• <b>To'lov:</b> {reLeadCard.paymentMethod === 'mortgage' ? 'Ipoteka' : reLeadCard.paymentMethod === 'installments' ? 'Rassrochka 0%' : 'Naqd'}</p>
                <p>• <b>Keyingi Qadam:</b> {reLeadCard.nextStep || 'Ko\'rik va shartnoma'}</p>
              </div>
            </div>
          )}

          {activeTabSubView === 'summary' && (
            <div className="bg-white border border-[rgba(22,21,17,0.14)] rounded-[22px] p-6 sm:p-7 space-y-6 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[rgba(22,21,17,0.08)] pb-4">
                <div>
                  <h3 className="font-serif text-xl sm:text-2xl text-[#161511] flex items-center gap-2">
                    <FileText className="w-5 h-5 text-[#0E7C86]" />
                    <span>{lang === 'uz' ? <>AI Rieltor <em className="italic text-[#0E7C86]">Qo'ng'iroq Dosyesi</em> & Tavsiya Qilingan Mulklar</> : <>CRM Досье Звонка и <em className="italic text-[#0E7C86]">Рекомендованные Объекты</em></>}</span>
                  </h3>
                  <p className="text-xs text-[#5D594E] mt-1">
                    {lang === 'uz'
                      ? 'Suhbat tahlili, BANT reytingi va Toshkent bazasidan mos 3 ta uy'
                      : 'Анализ переговоров, оценка BANT и 3 подобранных объекта по параметрам клиента.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleGenerateSummary}
                  disabled={isGeneratingSummary}
                  className="btn-pill btn-solid text-xs py-2 px-4 flex items-center gap-2 disabled:opacity-50"
                >
                  <Sparkles className="w-4 h-4 text-[#5CC8CF]" />
                  <span>{isGeneratingSummary ? 'Tahlil qilinmoqda...' : 'Dosyeni Qayta Generatsiya Qilish'}</span>
                </button>
              </div>

              {/* Temperature & Summary Banner */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="p-4 rounded-xl bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.1)] space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-mono uppercase tracking-wider text-[#5D594E] font-bold">Mijoz Harorati:</span>
                    <span className={`px-2.5 py-0.5 rounded-full text-xs font-mono font-bold uppercase flex items-center gap-1 border ${
                      reLeadCard.leadTemperature === 'hot'
                        ? 'bg-[rgba(196,85,45,0.1)] text-[#C4552D] border-[#C4552D]/30'
                        : reLeadCard.leadTemperature === 'warm'
                        ? 'bg-[rgba(201,138,18,0.1)] text-[#C98A12] border-[#C98A12]/30'
                        : 'bg-[rgba(14,124,134,0.1)] text-[#0E7C86] border-[#0E7C86]/30'
                    }`}>
                      <Flame className="w-3.5 h-3.5" />
                      {reLeadCard.leadTemperature || 'WARM'}
                    </span>
                  </div>
                  <p className="text-[11px] text-[#5D594E] leading-relaxed">
                    {crmSummaryData?.temperatureReason || 'Mijoz aniq parametrlar bo\'yicha qiziqish bildirdi.'}
                  </p>
                </div>

                <div className="md:col-span-2 p-4 rounded-xl bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.1)] space-y-1.5">
                  <span className="text-xs text-[#0E7C86] font-mono uppercase font-bold tracking-wider">Suhbat Mazmuni (Summary):</span>
                  <p className="text-xs text-[#161511] leading-relaxed">
                    {crmSummaryData?.callSummary || 'AI agent bilan Toshkent ko\'chmas mulki bo\'yicha telefon orqali samarali dastlabki maslahatlashuv o\'tkazildi.'}
                  </p>
                </div>
              </div>

              {/* BANT Qualification Cards */}
              <div className="space-y-2">
                <h4 className="text-xs font-mono uppercase tracking-wider text-[#5D594E] font-bold flex items-center gap-1.5">
                  <CheckSquare className="w-4 h-4 text-[#0E7C86]" />
                  <span>BANT Kwalifikatsiya Tahlili:</span>
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  <div className="p-3.5 rounded-xl bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.1)]">
                    <span className="text-[10px] text-[#0E7C86] font-bold uppercase font-mono">B — Budget</span>
                    <p className="text-xs text-[#161511] font-semibold mt-1">
                      {crmSummaryData?.qualificationBANT?.budget || reLeadCard.budgetRange || '$50,000 - $80,000'}
                    </p>
                  </div>
                  <div className="p-3.5 rounded-xl bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.1)]">
                    <span className="text-[10px] text-[#0E7C86] font-bold uppercase font-mono">A — Authority</span>
                    <p className="text-xs text-[#161511] font-semibold mt-1">
                      {crmSummaryData?.qualificationBANT?.authority || 'Asosiy xaridor (oila boshlig\'i)'}
                    </p>
                  </div>
                  <div className="p-3.5 rounded-xl bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.1)]">
                    <span className="text-[10px] text-[#C98A12] font-bold uppercase font-mono">N — Need</span>
                    <p className="text-xs text-[#161511] font-semibold mt-1">
                      {crmSummaryData?.qualificationBANT?.need || `${reLeadCard.district} tumanida ${reLeadCard.roomsCount}`}
                    </p>
                  </div>
                  <div className="p-3.5 rounded-xl bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.1)]">
                    <span className="text-[10px] text-[#C98A12] font-bold uppercase font-mono">T — Timeline</span>
                    <p className="text-xs text-[#161511] font-semibold mt-1">
                      {crmSummaryData?.qualificationBANT?.timeline || 'Shu oy ichida ko\'rish va qaror qilish'}
                    </p>
                  </div>
                </div>
              </div>

              {/* Matched Properties Catalog Simulation */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-mono uppercase tracking-wider text-[#5D594E] font-bold flex items-center gap-1.5">
                    <Home className="w-4 h-4 text-[#0E7C86]" />
                    <span>Mijoz Uchun Tanlangan 3 Ta Tavsiya:</span>
                  </h4>
                  <span className="text-[11px] font-mono text-[#0E7C86] font-medium">Bozor realligi bilan to'liq sinxron</span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  {(crmSummaryData?.matchedProperties || [
                    {
                      id: 'prop-1',
                      title: 'Modern City Mirabad Residence',
                      district: 'Mirobod',
                      price: '$68,000',
                      area: '62 m²',
                      rooms: '2 xonali',
                      roi: '11.5% yillik arenda',
                      badge: 'Top Tavsiya',
                      developer: 'Modern Stroy',
                    },
                    {
                      id: 'prop-2',
                      title: 'Chilanzar Green Park',
                      district: 'Chilonzor',
                      price: '$52,000',
                      area: '54 m²',
                      rooms: '2 xonali',
                      roi: '9.8% yillik arenda',
                      badge: 'Arzon & Qulay',
                      developer: 'Golden House',
                    },
                    {
                      id: 'prop-3',
                      title: 'Yunusabad Metro Plaza',
                      district: 'Yunusobod',
                      price: '$74,000',
                      area: '76 m²',
                      rooms: '3 xonali',
                      roi: '10.2% yillik arenda',
                      badge: 'Keng Maydon',
                      developer: 'NRG Uzbekistan',
                    },
                  ]).map((prop: any) => (
                    <div key={prop.id} className="p-4 rounded-xl bg-white border border-[rgba(22,21,17,0.14)] space-y-2 hover:border-[#0E7C86] transition-all shadow-2xs">
                      <div className="flex items-center justify-between">
                        <span className="px-2.5 py-0.5 rounded-full bg-[rgba(14,124,134,0.1)] text-[#0E7C86] text-[10px] font-mono font-bold border border-[#0E7C86]/30">
                          {prop.badge || 'Mos Variant'}
                        </span>
                        <span className="text-xs font-mono font-bold text-[#161511]">{prop.price}</span>
                      </div>
                      <h5 className="font-bold text-sm text-[#161511]">{prop.title}</h5>
                      <div className="flex items-center gap-2 text-[11px] text-[#5D594E]">
                        <span>📍 {prop.district}</span>
                        <span>•</span>
                        <span>📐 {prop.area}</span>
                        <span>•</span>
                        <span>🚪 {prop.rooms}</span>
                      </div>
                      <div className="pt-2 border-t border-[rgba(22,21,17,0.06)] flex items-center justify-between text-[11px]">
                        <span className="text-zinc-500">Quruvchi: {prop.developer || 'Zastroyshik'}</span>
                        <span className="text-[#0E7C86] font-bold font-mono">📈 {prop.roi}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {activeTabSubView === 'playbook' && (
            <div className="bg-white border border-[rgba(22,21,17,0.14)] rounded-[22px] p-6 sm:p-7 space-y-6 shadow-sm">
              <div className="flex items-center justify-between border-b border-[rgba(22,21,17,0.08)] pb-4">
                <div>
                  <h3 className="font-serif text-xl sm:text-2xl text-[#161511] flex items-center gap-2">
                    <BookOpen className="w-5 h-5 text-[#0E7C86]" />
                    <span>{lang === 'uz' ? <>Rieltor Skriptlari & <em className="italic text-[#0E7C86]">AI Agent Qo'llanmasi</em></> : <>Скрипты и Речевые Модули <em className="italic text-[#0E7C86]">Риелтора</em></>}</span>
                  </h3>
                  <p className="text-xs text-[#5D594E] mt-1">
                    {lang === 'uz'
                      ? 'AI qanday gapiradi, qanday cheklovlar o\'rnatilgan va e\'tirozlarni qanday bartaraf etadi.'
                      : 'Речевые модули, отработка возражений, защита от оффтопа и регламент дожима на просмотр.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTabSubView('agent')}
                  className="btn-pill btn-solid text-xs py-1.5 px-3.5 cursor-pointer"
                >
                  📞 Qo'ng'iroqqa o'tish
                </button>
              </div>

              {/* 5 Playbook Chapters */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* 1. First 10 Seconds */}
                <div className="p-4 rounded-xl bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.1)] space-y-2">
                  <div className="flex items-center gap-2">
                    <span className="w-6 h-6 rounded-full bg-[rgba(14,124,134,0.1)] text-[#0E7C86] text-xs font-mono font-bold flex items-center justify-center">1</span>
                    <h4 className="text-sm font-bold text-[#161511]">Dastlabki 10 Soniya (Kirish & Ishonch)</h4>
                  </div>
                  <p className="text-xs text-[#5D594E] leading-relaxed">
                    AI hech qachon "Men sun'iy intellektman" deb vaqt yo'qotmaydi. Birinchi soniyadayoq samimiy o'zbekcha salom beradi: <i>"Alo, assalomu alaykum! Xush ko'rdik, eshitaman sizni?"</i> — va darhol mijozga gapirish imkonini beradi.
                  </p>
                </div>

                {/* 2. LPMAMA Qualification */}
                <div className="p-4 rounded-xl bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.1)] space-y-2">
                  <div className="flex items-center gap-2">
                    <span className="w-6 h-6 rounded-full bg-[rgba(14,124,134,0.1)] text-[#0E7C86] text-xs font-mono font-bold flex items-center justify-center">2</span>
                    <h4 className="text-sm font-bold text-[#161511]">LPMAMA Kwalifikatsiya Zanjiri</h4>
                  </div>
                  <p className="text-xs text-[#5D594E] leading-relaxed">
                    Har bir replika oxirida tabiiy 1 ta savol beriladi: <b>L</b>ocation (tuman) → <b>P</b>rice (byudjet) → <b>M</b>otivation (yashashgami, investitsiyagami) → <b>A</b>gent → <b>M</b>ortgage (naqdmi, ipotekami) → <b>A</b>ppointment (ko'rish vaqti).
                  </p>
                </div>

                {/* 3. Objection Handling */}
                <div className="p-4 rounded-xl bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.1)] space-y-2">
                  <div className="flex items-center gap-2">
                    <span className="w-6 h-6 rounded-full bg-[rgba(201,138,18,0.1)] text-[#C98A12] text-xs font-mono font-bold flex items-center justify-center">3</span>
                    <h4 className="text-sm font-bold text-[#161511]">E'tirozlarni Bartaraf Etish (Objections)</h4>
                  </div>
                  <p className="text-xs text-[#5D594E] leading-relaxed">
                    • <i>"Juda qimmat":</i> Alternativ tuman yoki 0% muddatli to'lovni taklif qiladi.<br />
                    • <i>"Narxlar tushishini kutyapman":</i> Inflyatsiya va ijara daromadini (10-12%) tushuntiradi.<br />
                    • <i>"O'zim rieltorsiz olaman":</i> Xaridor uchun komissiya 0% ekanini va kadastr xavfsizligini ta'kidlaydi.
                  </p>
                </div>

                {/* 4. Strict Guardrail & Anti-Hallucination */}
                <div className="p-4 rounded-xl bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.1)] space-y-2">
                  <div className="flex items-center gap-2">
                    <span className="w-6 h-6 rounded-full bg-[rgba(196,85,45,0.1)] text-[#C4552D] text-xs font-mono font-bold flex items-center justify-center">4</span>
                    <h4 className="text-sm font-bold text-[#161511]">Cheklovlar & Halol Aniqlashtirish</h4>
                  </div>
                  <p className="text-xs text-[#5D594E] leading-relaxed">
                    • <b>Strict Domain:</b> Siyosat, pazandachilik yoki ob-havoga chalg'imaydi, 1 jumlada ko'chmas mulkka qaytaradi.<br />
                    • <b>Anti-Hallucination:</b> Agar g'o'ldirash yoki shovqin bo'lsa, o'zidan narx to'qimaydi, ochiq qayta so'raydi.
                  </p>
                </div>
              </div>
            </div>
          )}

          {activeTabSubView === 'agent' && (
            <div className="space-y-6">
              {/* STEP 1: Select Persona & Role */}
              <div className="bg-white border border-[rgba(22,21,17,0.14)] rounded-[22px] p-5 sm:p-7 space-y-4 shadow-sm">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="w-6 h-6 rounded-full bg-[rgba(14,124,134,0.1)] text-[#0E7C86] text-xs font-mono font-bold flex items-center justify-center">1</span>
                    <h3 className="font-serif text-lg sm:text-xl font-normal text-[#161511]">
                      {lang === 'uz' ? "Rol va Personajni Tanlang" : "Выберите Роль и Персонажа"}
                    </h3>
                  </div>
                  <span className="text-xs text-[#5D594E]">
                    {lang === 'uz' ? "AI kim nomidan gapiradi" : "Кто ведёт диалог"}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  {(Object.keys(personaConfig) as AgentPersonaType[]).map((key) => {
                    const conf = personaConfig[key];
                    const isSel = selectedPersona === key;
                    const Icon = conf.icon;
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => {
                          setSelectedPersona(key);
                          if (!selectedVoiceMeta.isCustom && !selectedCatalogVoice) {
                            if (key === 'supertaxi_ivr') {
                              setAgentVoiceId('Aoede');
                            } else if (key === 'tashkent_real_estate') {
                              setAgentVoiceId('Charon');
                            }
                          }
                          const topics = PERSONA_TOPICS[key];
                          if (topics) {
                            setCallTopic(lang === 'ru' ? topics.defaultTopicRu : topics.defaultTopicUz);
                          }
                        }}
                        className={`p-4 rounded-xl border text-left transition-all cursor-pointer relative flex flex-col justify-between ${
                          isSel
                            ? 'bg-[rgba(14,124,134,0.08)] border-[#0E7C86] shadow-2xs ring-1 ring-[#0E7C86]'
                            : 'bg-[#F4F1EA]/60 border-[rgba(22,21,17,0.1)] hover:border-[#161511]'
                        }`}
                      >
                        <div>
                          <div className="flex items-center justify-between mb-2">
                            <span className="p-2 rounded-lg bg-white border border-[rgba(22,21,17,0.08)]">
                              <Icon className={`w-4 h-4 ${isSel ? 'text-[#0E7C86]' : 'text-[#5D594E]'}`} />
                            </span>
                            {isSel && (
                              <span className="w-2.5 h-2.5 rounded-full bg-[#0E7C86]" />
                            )}
                          </div>
                          <h4 className="text-sm font-bold text-[#161511] mb-1">
                            {conf.titleUz.split('(')[0].trim()}
                          </h4>
                          <p className="text-[11px] text-[#5D594E] line-clamp-3 leading-relaxed">
                            {lang === 'uz' ? conf.descUz : conf.descRu}
                          </p>
                        </div>
                        <div className="mt-3 pt-2 border-t border-[rgba(22,21,17,0.06)] text-[10px] font-mono font-semibold text-[#0E7C86]">
                          {isSel ? (lang === 'uz' ? '✓ Tanlangan' : '✓ Выбрано') : (lang === 'uz' ? 'Tanlash uchun bosing' : 'Выбрать')}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* STEP 2: Topic & Context Input with Role-Specific Chips */}
              <div className="bg-white border border-[rgba(22,21,17,0.14)] rounded-[22px] p-5 sm:p-7 space-y-4 shadow-sm">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="w-6 h-6 rounded-full bg-[rgba(14,124,134,0.1)] text-[#0E7C86] text-xs font-mono font-bold flex items-center justify-center">2</span>
                    <h3 className="font-serif text-lg sm:text-xl font-normal text-[#161511]">
                      {lang === 'uz' ? "Muloqot Mavzusi yoki Savol" : "Тема Разговора или Контекст"}
                    </h3>
                  </div>
                  <span className="text-xs text-[#5D594E]">
                    {lang === 'uz' ? "AI qaysi mavzuda gapiradi" : "О чём пойдёт речь"}
                  </span>
                </div>

                <div className="space-y-3">
                  <input
                    type="text"
                    value={callTopic}
                    onChange={(e) => setCallTopic(e.target.value)}
                    placeholder={lang === 'uz' ? "Muloqot mavzusini kiriting yoki quyidagi variantlardan tanlang..." : "Введите тему разговора или выберите быстрый вариант ниже..."}
                    className="w-full bg-[#F4F1EA]/70 border border-[rgba(22,21,17,0.14)] rounded-xl px-4 py-3 text-xs sm:text-sm text-[#161511] focus:outline-none focus:border-[#0E7C86] transition-colors font-mono"
                  />

                  {/* Dynamic Topic Prompt Chips tailored to the active persona */}
                  <div>
                    <div className="text-[11px] font-medium text-[#5D594E] mb-1.5 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-[#0E7C86]" />
                      <span>{lang === 'uz' ? "Ushbu rol uchun tavsiya etilgan mavzular:" : "Рекомендованные темы для этой роли:"}</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {(PERSONA_TOPICS[selectedPersona]?.quickChips || []).map((chip, idx) => {
                        const chipText = lang === 'ru' ? chip.ru : chip.uz;
                        return (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => setCallTopic(chipText)}
                            className="px-3 py-1.5 bg-[#F4F1EA]/60 hover:bg-[#ECE7DB] border border-[rgba(22,21,17,0.12)] text-[11px] text-[#161511] rounded-full transition-all cursor-pointer font-medium flex items-center gap-1 active:scale-95"
                          >
                            <span>+</span>
                            <span>{chipText}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>

              {/* STEP 3: Unified 3-Tier Voice Selector (Curated / 2000+ Catalog / Owner Clones) */}
              <div className="bg-white border border-[rgba(22,21,17,0.14)] rounded-[22px] p-5 sm:p-7 space-y-5 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[rgba(22,21,17,0.08)] pb-4">
                  <div className="flex items-center gap-2">
                    <span className="w-6 h-6 rounded-full bg-[rgba(14,124,134,0.1)] text-[#0E7C86] text-xs font-mono font-bold flex items-center justify-center">
                      3
                    </span>
                    <h3 className="font-serif text-lg sm:text-xl font-normal text-[#161511]">
                      {lang === 'uz' ? 'Operator Ovozi va Suhbat Tili' : 'Голос Оператора и Язык Звонка'}
                    </h3>
                  </div>

                  {/* Segmented 3-Tier Voice Tabs */}
                  <div className="flex flex-wrap items-center gap-1.5 bg-[#F4F1EA] p-1 rounded-xl border border-[rgba(22,21,17,0.12)]">
                    <button
                      type="button"
                      onClick={() => setVoiceSectionTab('curated')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer ${
                        voiceSectionTab === 'curated'
                          ? 'bg-[#0E7C86] text-white shadow-2xs'
                          : 'text-[#5D594E] hover:text-[#161511]'
                      }`}
                    >
                      <Headphones className="w-3.5 h-3.5" />
                      <span>{lang === 'uz' ? 'Asosiy ovozlar' : 'Рекомендованные'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setVoiceSectionTab('catalog')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer ${
                        voiceSectionTab === 'catalog'
                          ? 'bg-[#0E7C86] text-white shadow-2xs'
                          : 'text-[#5D594E] hover:text-[#161511]'
                      }`}
                    >
                      <Globe className="w-3.5 h-3.5" />
                      <span>{lang === 'uz' ? 'Katalog (2 000+)' : 'Каталог (2 000+)'}</span>
                    </button>

                    {clonedVoiceOptions.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setVoiceSectionTab('cloned')}
                        className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer ${
                          voiceSectionTab === 'cloned'
                            ? 'bg-[#161511] text-[#F4F1EA] shadow-2xs'
                            : 'text-[#5D594E] hover:text-[#161511]'
                        }`}
                      >
                        <Sparkles className="w-3.5 h-3.5 text-[#C98A12]" />
                        <span>{lang === 'uz' ? 'Mening klonlarim' : 'Мои клоны'}</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* TAB 1: Curated Recommended Voices */}
                {voiceSectionTab === 'curated' && (
                  <div className="space-y-3">
                    <p className="text-xs text-[#5D594E]">
                      {lang === 'uz'
                        ? "O'zbek va rus tillarida tabiiy telefon muloqoti uchun saralangan operator ovozlari:"
                        : 'Отобранные голоса операторов для естественного телефонного диалога на узбекском и русском языках:'}
                    </p>

                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                      {REALTIME_VOICES.map((v) => {
                        const isSel = agentVoiceId.toLowerCase() === v.id.toLowerCase();
                        const isVoicePlaying = previewingVoiceId === v.id.toLowerCase();
                        return (
                          <div
                            key={v.id}
                            onClick={() => {
                              setSelectedCatalogVoice(null);
                              setAgentVoiceId(v.id);
                            }}
                            className={`p-4 rounded-xl border transition-all cursor-pointer relative flex flex-col justify-between ${
                              isSel
                                ? 'bg-[rgba(14,124,134,0.08)] border-[#0E7C86] shadow-2xs ring-1 ring-[#0E7C86]'
                                : 'bg-[#F4F1EA]/60 border-[rgba(22,21,17,0.1)] hover:border-[#161511]'
                            }`}
                          >
                            <div className="space-y-1.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-bold text-sm text-[#161511]">
                                  {lang === 'ru' ? v.nameRu : v.nameUz}
                                </span>
                                <span className="text-[10px] font-mono uppercase tracking-wide text-[#0E7C86] shrink-0">
                                  {lang === 'ru' ? v.badgeRu : v.badgeUz}
                                </span>
                              </div>
                              <p className="text-[11px] text-[#5D594E] leading-relaxed">
                                {lang === 'ru' ? v.toneRu : v.toneUz}
                              </p>
                            </div>

                            <div className="mt-3 pt-2.5 border-t border-[rgba(22,21,17,0.06)] flex items-center justify-between">
                              <span className="text-[10px] font-mono text-[#7D7A70]">
                                {v.gender === 'male'
                                  ? lang === 'uz'
                                    ? 'Erkak ovozi'
                                    : 'Мужской тембр'
                                  : lang === 'uz'
                                  ? 'Ayol ovozi'
                                  : 'Женский тембр'}
                              </span>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleVoicePreview(v.id.toLowerCase());
                                }}
                                className={`px-2.5 py-1 rounded-lg text-[11px] font-mono font-medium flex items-center gap-1 transition-all cursor-pointer ${
                                  isVoicePlaying
                                    ? 'bg-[#0E7C86] text-white'
                                    : 'bg-white border border-[rgba(22,21,17,0.14)] text-[#161511] hover:bg-[#ECE7DB]'
                                }`}
                                title={isVoicePlaying ? "To'xtatish" : 'Ovozni tinglash'}
                              >
                                {isVoicePlaying ? (
                                  <>
                                    <Square className="w-2.5 h-2.5 fill-current" />
                                    <span>{lang === 'ru' ? 'Пауза' : 'Pauza'}</span>
                                  </>
                                ) : (
                                  <>
                                    <Play className="w-2.5 h-2.5 fill-current" />
                                    <span>{lang === 'ru' ? 'Слушать' : 'Tinglash'}</span>
                                  </>
                                )}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* TAB 2: 2,000+ Live Voice Catalog Search */}
                {voiceSectionTab === 'catalog' && (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                      <div className="sm:col-span-6 relative">
                        <Search className="w-4 h-4 text-[#7D7A70] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          type="text"
                          value={catalogSearch}
                          onChange={(e) => setCatalogSearch(e.target.value)}
                          placeholder={
                            lang === 'uz'
                              ? "Ovoz nomi yoki tavsifi bo'yicha qidirish..."
                              : 'Поиск по имени или характеру голоса...'
                          }
                          className="w-full bg-[#F4F1EA]/70 border border-[rgba(22,21,17,0.14)] rounded-xl pl-9 pr-3 py-2.5 text-xs text-[#161511] focus:outline-none focus:border-[#0E7C86]"
                        />
                      </div>

                      <div className="sm:col-span-3">
                        <select
                          value={catalogLang}
                          onChange={(e) => setCatalogLang(e.target.value as any)}
                          className="w-full bg-[#F4F1EA]/70 border border-[rgba(22,21,17,0.14)] rounded-xl px-3 py-2.5 text-xs text-[#161511] focus:outline-none focus:border-[#0E7C86]"
                        >
                          <option value="">{lang === 'uz' ? 'Barcha tillar' : 'Все языки'}</option>
                          <option value="uz">O'zbek (uz)</option>
                          <option value="ru">Русский (ru)</option>
                          <option value="en">English (en)</option>
                          <option value="tr">Türkçe (tr)</option>
                        </select>
                      </div>

                      <div className="sm:col-span-3">
                        <select
                          value={catalogGender}
                          onChange={(e) => setCatalogGender(e.target.value as any)}
                          className="w-full bg-[#F4F1EA]/70 border border-[rgba(22,21,17,0.14)] rounded-xl px-3 py-2.5 text-xs text-[#161511] focus:outline-none focus:border-[#0E7C86]"
                        >
                          <option value="">{lang === 'uz' ? 'Barcha jinslar' : 'Любой пол'}</option>
                          <option value="female">{lang === 'uz' ? 'Ayol ovozi' : 'Женский'}</option>
                          <option value="male">{lang === 'uz' ? 'Erkak ovozi' : 'Мужской'}</option>
                        </select>
                      </div>
                    </div>

                    {!isAuthenticated ? (
                      <div className="p-5 rounded-xl bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.1)] text-center text-xs text-[#5D594E]">
                        {lang === 'uz'
                          ? "Kengaytirilgan ovozlar katalogini ochish uchun tizimga kiring."
                          : 'Войдите в аккаунт, чтобы искать голоса в расширенном каталоге.'}
                      </div>
                    ) : catalogLoading ? (
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                        {[1, 2, 3, 4, 5, 6].map((n) => (
                          <div
                            key={n}
                            className="p-4 rounded-xl bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.08)] space-y-2 animate-pulse"
                          >
                            <div className="h-4 w-28 bg-[rgba(22,21,17,0.1)] rounded" />
                            <div className="h-3 w-full bg-[rgba(22,21,17,0.08)] rounded" />
                            <div className="h-3 w-2/3 bg-[rgba(22,21,17,0.06)] rounded" />
                          </div>
                        ))}
                      </div>
                    ) : catalogUnavailable || catalogVoices.length === 0 ? (
                      <div className="p-5 rounded-xl bg-[#F4F1EA]/60 border border-[rgba(22,21,17,0.1)] text-center space-y-1.5">
                        <p className="text-xs font-semibold text-[#161511]">
                          {catalogUnavailable
                            ? lang === 'uz'
                              ? "Katalog hozircha javob bermadi — «Asosiy ovozlar» bo'limidan foydalaning."
                              : 'Каталог временно недоступен — выберите голос во вкладке «Рекомендованные».'
                            : lang === 'uz'
                            ? "Ushbu filtrlar bo'yicha ovoz topilmadi."
                            : 'По заданным фильтрам голосов не найдено.'}
                        </p>
                      </div>
                    ) : (
                      <>
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 max-h-[340px] overflow-y-auto pr-1">
                          {catalogVoices.map((cv) => {
                            const isSel = agentVoiceId === cv.id;
                            return (
                              <button
                                key={cv.id}
                                type="button"
                                onClick={() => {
                                  setSelectedCatalogVoice(cv);
                                  setAgentVoiceId(cv.id);
                                }}
                                className={`p-3.5 rounded-xl border text-left transition-all cursor-pointer flex flex-col justify-between ${
                                  isSel
                                    ? 'bg-[rgba(14,124,134,0.08)] border-[#0E7C86] ring-1 ring-[#0E7C86]'
                                    : 'bg-[#F4F1EA]/55 border-[rgba(22,21,17,0.1)] hover:border-[#161511]'
                                }`}
                              >
                                <div className="space-y-1">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="font-bold text-xs text-[#161511] truncate">
                                      {cv.displayName}
                                    </span>
                                    <span className="text-[10px] font-mono text-[#0E7C86] uppercase shrink-0">
                                      {[cv.languageCode, cv.gender].filter(Boolean).join(' · ') || 'VOICE'}
                                    </span>
                                  </div>
                                  {cv.description && (
                                    <p className="text-[11px] text-[#5D594E] line-clamp-2 leading-relaxed">
                                      {cv.description}
                                    </p>
                                  )}
                                </div>
                                <div className="mt-2.5 pt-2 border-t border-[rgba(22,21,17,0.06)] flex items-center justify-between text-[10px] font-mono text-[#7D7A70]">
                                  <span className="truncate max-w-[140px]">{cv.accent || cv.pitch || cv.id}</span>
                                  <span className="text-[#0E7C86] font-semibold">
                                    {isSel
                                      ? lang === 'uz'
                                        ? '✓ Tanlangan'
                                        : '✓ Выбрано'
                                      : lang === 'uz'
                                      ? 'Tanlash'
                                      : 'Выбрать'}
                                  </span>
                                </div>
                              </button>
                            );
                          })}
                        </div>

                        {catalogNextToken && (
                          <div className="flex justify-center pt-1">
                            <button
                              type="button"
                              disabled={catalogLoadingMore}
                              onClick={() => fetchVoiceCatalog({ append: true, pageToken: catalogNextToken })}
                              className="px-4 py-2 rounded-xl bg-[#F4F1EA] hover:bg-[#ECE7DB] border border-[rgba(22,21,17,0.14)] text-xs font-semibold text-[#161511] flex items-center gap-2 cursor-pointer disabled:opacity-60"
                            >
                              {catalogLoadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                              <span>{lang === 'uz' ? "Ko'proq yuklash" : 'Загрузить ещё'}</span>
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}

                {/* TAB 3: Owner / User Cloned Voices */}
                {voiceSectionTab === 'cloned' && clonedVoiceOptions.length > 0 && (
                  <div className="space-y-3">
                    <div className="p-3.5 rounded-xl bg-[#F4F1EA]/80 border border-[rgba(22,21,17,0.1)] text-xs text-[#161511] flex items-start gap-2.5">
                      <Sparkles className="w-4 h-4 text-[#C98A12] shrink-0 mt-0.5" />
                      <div>
                        <b className="font-semibold block">
                          {lang === 'uz'
                            ? 'Shaxsiy klonlangan ovozlar'
                            : 'Персональные клонированные голоса'}
                        </b>
                        <p className="text-[11px] text-[#5D594E] mt-0.5 leading-relaxed">
                          {tier3LiveClonedEnabled
                            ? lang === 'uz'
                              ? "Klonlangan ovozlar to'g'ridan-to'g'ri jonli rejimda ishlaydi (zarurat bo'lsa oqimli TTS rejimiga avtomatik o'tadi)."
                              : 'Клонированные голоса работают напрямую в живом звонке с автоматическим резервным переходом в потоковый TTS.'
                            : lang === 'uz'
                            ? "Klonlangan ovozlar avtomatik ravishda oqimli TTS rejimida ulanadi — qo'ng'iroq xatosiz boshlanadi."
                            : 'Клонированные голоса автоматически подключаются в потоковом TTS-режиме без задержек на переключение.'}
                        </p>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                      {clonedVoiceOptions.map((cv) => {
                        const targetId = cv.voiceId || cv.id;
                        const isSel = agentVoiceId === targetId || agentVoiceId === cv.id;
                        return (
                          <div
                            key={cv.id}
                            onClick={() => {
                              setSelectedCatalogVoice(null);
                              setAgentVoiceId(targetId);
                            }}
                            className={`p-4 rounded-xl border transition-all cursor-pointer relative flex flex-col justify-between ${
                              isSel
                                ? 'bg-[rgba(14,124,134,0.08)] border-[#0E7C86] shadow-2xs ring-1 ring-[#0E7C86]'
                                : 'bg-[#F4F1EA]/60 border-[rgba(22,21,17,0.1)] hover:border-[#161511]'
                            }`}
                          >
                            <div className="space-y-1.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-bold text-sm text-[#161511] truncate">{cv.name}</span>
                                <span className="text-[10px] font-mono uppercase text-[#C98A12] shrink-0">
                                  {lang === 'ru' ? 'Личный' : 'Shaxsiy'}
                                </span>
                              </div>
                              <p className="text-[11px] text-[#5D594E] line-clamp-2 leading-relaxed">
                                {cv.style || cv.customPersonaPrompt || cv.timbre}
                              </p>
                            </div>
                            <div className="mt-3 pt-2.5 border-t border-[rgba(22,21,17,0.06)] flex items-center justify-between text-[10px] font-mono text-[#0E7C86]">
                              <span>ID: {targetId.slice(0, 14)}...</span>
                              <span className="font-bold">
                                {isSel
                                  ? lang === 'uz'
                                    ? '✓ Tanlangan'
                                    : '✓ Выбрано'
                                  : lang === 'uz'
                                  ? 'Tanlash'
                                  : 'Выбрать'}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Unified Call Action Bar */}
                <div className="pt-2 border-t border-[rgba(22,21,17,0.08)]">
                  <div className="p-5 rounded-2xl bg-[#F4F1EA]/80 border border-[rgba(22,21,17,0.12)] flex flex-col sm:flex-row items-center justify-between gap-4">
                    <div className="space-y-1 text-center sm:text-left">
                      <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2.5">
                        <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse" />
                        <h4 className="text-base font-bold text-[#161511]">
                          {selectedVoiceMeta.label}
                        </h4>
                        <div className="inline-flex items-center rounded-lg border border-[rgba(22,21,17,0.14)] bg-white p-0.5 text-[11px] font-mono">
                          <button
                            type="button"
                            onClick={() => handleSwitchCallLang('uz')}
                            className={`px-2 py-0.5 rounded-md cursor-pointer transition-colors ${
                              activeCallLang === 'uz'
                                ? 'bg-[#0E7C86] text-white font-bold'
                                : 'text-[#5D594E] hover:text-[#161511]'
                            }`}
                          >
                            UZ
                          </button>
                          <button
                            type="button"
                            onClick={() => handleSwitchCallLang('ru')}
                            className={`px-2 py-0.5 rounded-md cursor-pointer transition-colors ${
                              activeCallLang === 'ru'
                                ? 'bg-[#0E7C86] text-white font-bold'
                                : 'text-[#5D594E] hover:text-[#161511]'
                            }`}
                          >
                            RU
                          </button>
                        </div>
                      </div>
                      <p className="text-xs text-[#5D594E] leading-relaxed">
                        {lang === 'uz'
                          ? "Jonli ovozli aloqa tayyor — suhbat davomida UZ/RU tilini almashtirish mumkin."
                          : 'Голосовой оператор готов к звонку — язык диалога UZ/RU можно переключить в любой момент.'}
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={handleStartCall}
                      className="w-full sm:w-auto px-8 py-4 rounded-full bg-[#161511] hover:bg-[#0A5A62] text-[#F4F1EA] font-semibold text-sm sm:text-base flex items-center justify-center gap-3 transition-all cursor-pointer shadow-md active:scale-98 shrink-0"
                    >
                      <PhoneCall className="w-5 h-5 fill-current text-[#5CC8CF]" />
                      <span>
                        {lang === 'uz' ? "Qo'ng'iroqni Boshlash" : 'Начать голосовой звонок'}
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};
