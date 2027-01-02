interface CountryFlagProps {
  code: string;
  className?: string;
}

const NAME_TO_ISO: Record<string, string> = {
  poland: 'PL',
  germany: 'DE',
  netherlands: 'NL',
  'united kingdom': 'GB',
  uk: 'GB',
  'great britain': 'GB',
  'united states': 'US',
  usa: 'US',
  france: 'FR',
  finland: 'FI',
  sweden: 'SE',
  italy: 'IT',
  ireland: 'IE',
  spain: 'ES',
  austria: 'AT',
  switzerland: 'CH',
  greece: 'GR',
  turkey: 'TR',
  turkiye: 'TR',
  japan: 'JP',
  singapore: 'SG',
  australia: 'AU',
  'south korea': 'KR',
  korea: 'KR',
  'hong kong': 'HK',
  india: 'IN',
  indonesia: 'ID',
  malaysia: 'MY',
  thailand: 'TH',
  vietnam: 'VN',
  brazil: 'BR',
  chile: 'CL',
  argentina: 'AR',
  peru: 'PE',
  mexico: 'MX',
  colombia: 'CO',
  canada: 'CA',
  qatar: 'QA',
  'united arab emirates': 'AE',
  uae: 'AE',
  'south africa': 'ZA',
  israel: 'IL',
};

export function normalizeCountryIso(raw: string | undefined | null): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.length === 2) return trimmed.toUpperCase();
  return NAME_TO_ISO[trimmed.toLowerCase()] ?? trimmed.slice(0, 2).toUpperCase();
}

export function CountryFlag({ code, className = 'w-4 h-3' }: CountryFlagProps) {
  const iso = normalizeCountryIso(code);

  const renderGraphic = () => {
    switch (iso) {
      case 'PL':
        return (
          <>
            <rect width="24" height="8" fill="#FFFFFF" />
            <rect y="8" width="24" height="8" fill="#DC143C" />
          </>
        );
      case 'DE':
        return (
          <>
            <rect width="24" height="5.33" fill="#111111" />
            <rect y="5.33" width="24" height="5.34" fill="#DD0000" />
            <rect y="10.67" width="24" height="5.33" fill="#FFCE00" />
          </>
        );
      case 'NL':
        return (
          <>
            <rect width="24" height="5.33" fill="#AE1C28" />
            <rect y="5.33" width="24" height="5.34" fill="#FFFFFF" />
            <rect y="10.67" width="24" height="5.33" fill="#21468B" />
          </>
        );
      case 'FR':
        return (
          <>
            <rect width="8" height="16" fill="#002395" />
            <rect x="8" width="8" height="16" fill="#FFFFFF" />
            <rect x="16" width="8" height="16" fill="#ED2939" />
          </>
        );
      case 'IT':
        return (
          <>
            <rect width="8" height="16" fill="#009246" />
            <rect x="8" width="8" height="16" fill="#FFFFFF" />
            <rect x="16" width="8" height="16" fill="#CE2B37" />
          </>
        );
      case 'IE':
        return (
          <>
            <rect width="8" height="16" fill="#169B62" />
            <rect x="8" width="8" height="16" fill="#FFFFFF" />
            <rect x="16" width="8" height="16" fill="#FF883E" />
          </>
        );
      case 'PE':
        return (
          <>
            <rect width="8" height="16" fill="#D91023" />
            <rect x="8" width="8" height="16" fill="#FFFFFF" />
            <rect x="16" width="8" height="16" fill="#D91023" />
          </>
        );
      case 'MX':
        return (
          <>
            <rect width="8" height="16" fill="#006847" />
            <rect x="8" width="8" height="16" fill="#FFFFFF" />
            <rect x="16" width="8" height="16" fill="#CE1126" />
            <circle cx="12" cy="8" r="2.2" fill="#7C5A2B" />
          </>
        );
      case 'AT':
        return (
          <>
            <rect width="24" height="5.33" fill="#ED2939" />
            <rect y="5.33" width="24" height="5.34" fill="#FFFFFF" />
            <rect y="10.67" width="24" height="5.33" fill="#ED2939" />
          </>
        );
      case 'ES':
        return (
          <>
            <rect width="24" height="4" fill="#AA151B" />
            <rect y="4" width="24" height="8" fill="#F1BF00" />
            <rect y="12" width="24" height="4" fill="#AA151B" />
          </>
        );
      case 'CH':
        return (
          <>
            <rect width="24" height="16" fill="#D52B1E" />
            <rect x="10" y="3" width="4" height="10" fill="#FFFFFF" />
            <rect x="7" y="6" width="10" height="4" fill="#FFFFFF" />
          </>
        );
      case 'GB':
        return (
          <>
            <rect width="24" height="16" fill="#012169" />
            <path d="M0,0 L24,16 M24,0 L0,16" stroke="#FFFFFF" strokeWidth="3.2" />
            <path d="M0,0 L24,16 M24,0 L0,16" stroke="#C8102E" strokeWidth="1.6" />
            <path d="M12,0 V16 M0,8 H24" stroke="#FFFFFF" strokeWidth="4.6" />
            <path d="M12,0 V16 M0,8 H24" stroke="#C8102E" strokeWidth="2.6" />
          </>
        );
      case 'US':
        return (
          <>
            <rect width="24" height="16" fill="#B22234" />
            <rect y="2.3" width="24" height="2.2" fill="#FFFFFF" />
            <rect y="6.8" width="24" height="2.2" fill="#FFFFFF" />
            <rect y="11.3" width="24" height="2.2" fill="#FFFFFF" />
            <rect width="11" height="8.8" fill="#3C3B6E" />
            <circle cx="3" cy="2.5" r="0.8" fill="#FFFFFF" />
            <circle cx="6.2" cy="2.5" r="0.8" fill="#FFFFFF" />
            <circle cx="9.2" cy="2.5" r="0.8" fill="#FFFFFF" />
            <circle cx="4.6" cy="4.6" r="0.8" fill="#FFFFFF" />
            <circle cx="7.8" cy="4.6" r="0.8" fill="#FFFFFF" />
            <circle cx="3" cy="6.8" r="0.8" fill="#FFFFFF" />
            <circle cx="6.2" cy="6.8" r="0.8" fill="#FFFFFF" />
            <circle cx="9.2" cy="6.8" r="0.8" fill="#FFFFFF" />
          </>
        );
      case 'CA':
        return (
          <>
            <rect width="6.5" height="16" fill="#FF0000" />
            <rect x="6.5" width="11" height="16" fill="#FFFFFF" />
            <rect x="17.5" width="6.5" height="16" fill="#FF0000" />
            <polygon points="12,3.5 13.4,7 15.5,6.4 14.2,9 16,10.2 13,10.7 13,13 11,13 11,10.7 8,10.2 9.8,9 8.5,6.4 10.6,7" fill="#FF0000" />
          </>
        );
      case 'JP':
        return (
          <>
            <rect width="24" height="16" fill="#FFFFFF" />
            <circle cx="12" cy="8" r="4.6" fill="#BC002D" />
          </>
        );
      case 'KR':
        return (
          <>
            <rect width="24" height="16" fill="#FFFFFF" />
            <circle cx="12" cy="8" r="4.2" fill="#CD2E3A" />
            <path d="M7.8,8 A4.2,4.2 0 0,0 16.2,8 A2.1,2.1 0 0,0 12,8 A2.1,2.1 0 0,1 7.8,8 Z" fill="#0047A0" />
            <path d="M4,3 L6.5,4.8 M4,13 L6.5,11.2 M17.5,4.8 L20,3 M17.5,11.2 L20,13" stroke="#111111" strokeWidth="1.2" />
          </>
        );
      case 'SG':
        return (
          <>
            <rect width="24" height="8" fill="#EF3340" />
            <rect y="8" width="24" height="8" fill="#FFFFFF" />
            <circle cx="5.6" cy="4" r="2.4" fill="#FFFFFF" />
            <circle cx="6.5" cy="4" r="2.1" fill="#EF3340" />
          </>
        );
      case 'AU':
        return (
          <>
            <rect width="24" height="16" fill="#00008B" />
            <rect width="10.5" height="7.5" fill="#012169" />
            <path d="M0,0 L10.5,7.5 M10.5,0 L0,7.5" stroke="#FFFFFF" strokeWidth="1.4" />
            <path d="M5.25,0 V7.5 M0,3.75 H10.5" stroke="#C8102E" strokeWidth="1.4" />
            <circle cx="5.2" cy="11.8" r="1.4" fill="#FFFFFF" />
            <circle cx="18" cy="4.2" r="1" fill="#FFFFFF" />
            <circle cx="20.5" cy="7.5" r="0.9" fill="#FFFFFF" />
            <circle cx="16.2" cy="8.8" r="0.9" fill="#FFFFFF" />
            <circle cx="18.4" cy="12" r="1.1" fill="#FFFFFF" />
          </>
        );
      case 'BR':
        return (
          <>
            <rect width="24" height="16" fill="#009C3B" />
            <polygon points="12,2 21.5,8 12,14 2.5,8" fill="#FFDF00" />
            <circle cx="12" cy="8" r="3.4" fill="#002776" />
          </>
        );
      case 'SE':
        return (
          <>
            <rect width="24" height="16" fill="#006AA7" />
            <rect x="7" width="3" height="16" fill="#FECC00" />
            <rect y="6.5" width="24" height="3" fill="#FECC00" />
          </>
        );
      case 'FI':
        return (
          <>
            <rect width="24" height="16" fill="#FFFFFF" />
            <rect x="6.5" width="3.5" height="16" fill="#003580" />
            <rect y="6.25" width="24" height="3.5" fill="#003580" />
          </>
        );
      case 'GR':
        return (
          <>
            <rect width="24" height="16" fill="#0D5EAF" />
            <rect y="2" width="24" height="1.8" fill="#FFFFFF" />
            <rect y="5.6" width="24" height="1.8" fill="#FFFFFF" />
            <rect y="9.2" width="24" height="1.8" fill="#FFFFFF" />
            <rect y="12.8" width="24" height="1.8" fill="#FFFFFF" />
            <rect width="9" height="9" fill="#0D5EAF" />
            <rect x="3.7" width="1.6" height="9" fill="#FFFFFF" />
            <rect y="3.7" width="9" height="1.6" fill="#FFFFFF" />
          </>
        );
      case 'TR':
        return (
          <>
            <rect width="24" height="16" fill="#E30A17" />
            <circle cx="9.6" cy="8" r="4" fill="#FFFFFF" />
            <circle cx="10.8" cy="8" r="3.2" fill="#E30A17" />
            <circle cx="14.5" cy="8" r="1.3" fill="#FFFFFF" />
          </>
        );
      case 'IN':
        return (
          <>
            <rect width="24" height="5.33" fill="#FF9933" />
            <rect y="5.33" width="24" height="5.34" fill="#FFFFFF" />
            <rect y="10.67" width="24" height="5.33" fill="#138808" />
            <circle cx="12" cy="8" r="2.1" fill="none" stroke="#000080" strokeWidth="0.9" />
          </>
        );
      case 'ID':
        return (
          <>
            <rect width="24" height="8" fill="#FF0000" />
            <rect y="8" width="24" height="8" fill="#FFFFFF" />
          </>
        );
      case 'MY':
        return (
          <>
            <rect width="24" height="16" fill="#CC0001" />
            <rect y="2.3" width="24" height="2.2" fill="#FFFFFF" />
            <rect y="6.8" width="24" height="2.2" fill="#FFFFFF" />
            <rect y="11.3" width="24" height="2.2" fill="#FFFFFF" />
            <rect width="12" height="9" fill="#010066" />
            <circle cx="5.2" cy="4.5" r="2.5" fill="#FFCC00" />
            <circle cx="6.2" cy="4.5" r="2.1" fill="#010066" />
            <circle cx="8.6" cy="4.5" r="1.1" fill="#FFCC00" />
          </>
        );
      case 'AR':
        return (
          <>
            <rect width="24" height="5.33" fill="#74ACDF" />
            <rect y="5.33" width="24" height="5.34" fill="#FFFFFF" />
            <rect y="10.67" width="24" height="5.33" fill="#74ACDF" />
            <circle cx="12" cy="8" r="1.8" fill="#F6B40E" />
          </>
        );
      case 'CL':
        return (
          <>
            <rect width="24" height="8" fill="#FFFFFF" />
            <rect y="8" width="24" height="8" fill="#D52B1E" />
            <rect width="8.5" height="8" fill="#0039A6" />
            <circle cx="4.25" cy="4" r="1.6" fill="#FFFFFF" />
          </>
        );
      case 'QA':
        return (
          <>
            <rect width="24" height="16" fill="#8A1538" />
            <polygon points="0,0 7.2,0 9.6,1.6 7.2,3.2 9.6,4.8 7.2,6.4 9.6,8 7.2,9.6 9.6,11.2 7.2,12.8 9.6,14.4 7.2,16 0,16" fill="#FFFFFF" />
          </>
        );
      case 'AE':
        return (
          <>
            <rect x="6" width="18" height="5.33" fill="#00732F" />
            <rect x="6" y="5.33" width="18" height="5.34" fill="#FFFFFF" />
            <rect x="6" y="10.67" width="18" height="5.33" fill="#000000" />
            <rect width="6" height="16" fill="#FF0000" />
          </>
        );
      case 'IL':
        return (
          <>
            <rect width="24" height="16" fill="#FFFFFF" />
            <rect y="2" width="24" height="2.4" fill="#0038B8" />
            <rect y="11.6" width="24" height="2.4" fill="#0038B8" />
            <polygon points="12,5 14.5,9.5 9.5,9.5" fill="none" stroke="#0038B8" strokeWidth="1" />
            <polygon points="12,11 14.5,6.5 9.5,6.5" fill="none" stroke="#0038B8" strokeWidth="1" />
          </>
        );
      case 'ZA':
        return (
          <>
            <rect width="24" height="8" fill="#E03C31" />
            <rect y="8" width="24" height="8" fill="#001489" />
            <path d="M0,0 L11,8 L0,16 M11,8 L24,8" stroke="#FFFFFF" strokeWidth="4.6" fill="none" />
            <path d="M0,0 L11,8 L0,16 M11,8 L24,8" stroke="#007749" strokeWidth="2.8" fill="none" />
            <polygon points="0,2.5 7,8 0,13.5" fill="#000000" stroke="#FFB81C" strokeWidth="1.2" />
          </>
        );
      default:
        return (
          <>
            <rect width="24" height="16" fill="#1E293B" />
            <text
              x="12"
              y="10.8"
              textAnchor="middle"
              fontSize="7.5"
              fontWeight="700"
              fontFamily="monospace"
              fill="#CBD5E1"
            >
              {iso || '??'}
            </text>
          </>
        );
    }
  };

  return (
    <svg
      viewBox="0 0 24 16"
      aria-hidden="true"
      className={`${className} rounded-[2px] border border-white/15 shrink-0 overflow-hidden`}
    >
      {renderGraphic()}
    </svg>
  );
}
