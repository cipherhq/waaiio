// ═══════════════════════════════════════════════════════
// Waaiio Shared Constants — Multi-Industry Platform
// ═══════════════════════════════════════════════════════

export const APP_NAME = 'Waaiio';
export const APP_TAGLINE = 'WhatsApp Automation for Every Business';
export const BOOKING_REF_PREFIX = 'BW';
export const TRIAL_DAYS = 14;

// ── Flow Types ──
export type FlowType = 'scheduling' | 'appointment' | 'payment' | 'ordering' | 'ticketing' | 'reservation' | 'queue' | 'table_reservation';
export type BusinessCategoryKey =
  | 'restaurant' | 'barber' | 'spa' | 'salon' | 'gym' | 'clinic'
  | 'consultant' | 'church' | 'mosque' | 'school' | 'ngo'
  | 'shop' | 'food_delivery' | 'events' | 'event_services' | 'transport' | 'cinema'
  | 'car_park' | 'tattoo' | 'real_estate' | 'travel_agency'
  | 'logistics' | 'taxi' | 'government'
  | 'crowdfunding_org' | 'laundry' | 'veterinary' | 'dental'
  | 'coworking' | 'tutor' | 'photographer'
  | 'pharmacy' | 'hotel' | 'car_wash' | 'catering'
  | 'funeral' | 'tailor' | 'shortlet'
  | 'nail_tech' | 'mua' | 'pet_grooming' | 'therapy' | 'bakery'
  | 'mechanic' | 'cleaning' | 'plumber' | 'pest_control' | 'driving_school'
  | 'music_studio' | 'legal' | 'daycare' | 'printing' | 'car_rental'
  | 'supermarket' | 'security' | 'accounting'
  // Food & Dining (new)
  | 'cafe' | 'bar' | 'lounge' | 'food_truck'
  // Fitness (new)
  | 'yoga' | 'pilates' | 'dance' | 'martial_arts' | 'bootcamp'
  // Transport & Logistics (new)
  | 'courier' | 'moving' | 'bus'
  // Education & Training (new)
  | 'language_school' | 'training_academy'
  // Pet Services (new)
  | 'dog_walking' | 'pet_boarding' | 'pet_training'
  // Creative & Media (new)
  | 'videographer' | 'dj' | 'graphic_designer' | 'content_creator'
  // Real Estate & Property (new)
  | 'property_manager' | 'mortgage_broker'
  // Home & Auto Services (new)
  | 'handyman' | 'hvac' | 'landscaping' | 'electrician'
  // Beauty & Wellness (new)
  | 'medspa' | 'lash_tech' | 'waxing'
  // Health & Medical (new)
  | 'optician' | 'physiotherapy'
  // Legacy (merged into 'shop', kept for backward compat)
  | 'instagram_vendor' | 'mall_vendor'
  | 'other';
export type SubscriptionTier = 'free' | 'growth' | 'business';

/** Maps internal tier names to customer-facing marketing names */
export const TIER_MARKETING_NAMES: Record<SubscriptionTier, string> = {
  free: 'Starter',
  growth: 'Pro',
  business: 'Premium',
};

export type CountryCode = string;
export type PaymentGatewayName = 'paystack' | 'stripe' | 'flutterwave' | 'square' | 'paypal';

// Re-export capability types for convenience
export type { CapabilityId } from '@/lib/capabilities/types';

// ── Country Configuration ──

interface CountryConfig {
  name: string;
  flag: string;
  dialingCode: string;
  currencyCode: string;
  currencySymbol: string;
  currencyLocale: string;
  paymentGateway: PaymentGatewayName;
  phoneDigits: number;
  phonePattern: RegExp;
  phonePlaceholder: string;
  cities: Record<string, { name: string; neighborhoods: string[] }>;
}

export const COUNTRIES: Record<CountryCode, CountryConfig> = {
  NG: {
    name: 'Nigeria',
    flag: '\ud83c\uddf3\ud83c\uddec',
    dialingCode: '+234',
    currencyCode: 'NGN',
    currencySymbol: '\u20a6',
    currencyLocale: 'en-NG',
    paymentGateway: 'paystack',
    phoneDigits: 10,
    phonePattern: /^[789]\d{9}$/,
    phonePlaceholder: '8012345678',
    cities: {
      lagos: {
        name: 'Lagos',
        neighborhoods: ['Victoria Island', 'Ikoyi', 'Lekki Phase 1', 'Lekki Phase 2', 'Ikeja GRA', 'Yaba', 'Surulere', 'Ajah', 'Maryland', 'Magodo'],
      },
      abuja: {
        name: 'Abuja',
        neighborhoods: ['Wuse', 'Wuse 2', 'Maitama', 'Garki', 'Asokoro', 'Jabi', 'Gwarinpa', 'Utako', 'Central Area', 'Katampe'],
      },
      port_harcourt: {
        name: 'Port Harcourt',
        neighborhoods: ['GRA Phase 1', 'GRA Phase 2', 'Trans-Amadi', 'Old GRA', 'Rumuola', 'Elekahia', 'Rumuokwurusi', 'Peter Odili Road'],
      },
    },
  },
  US: {
    name: 'United States',
    flag: '\ud83c\uddfa\ud83c\uddf8',
    dialingCode: '+1',
    currencyCode: 'USD',
    currencySymbol: '$',
    currencyLocale: 'en-US',
    paymentGateway: 'stripe',
    phoneDigits: 10,
    phonePattern: /^[2-9]\d{9}$/,
    phonePlaceholder: '2025551234',
    cities: {
      new_york: {
        name: 'New York',
        neighborhoods: ['Manhattan', 'Brooklyn', 'Queens', 'Bronx', 'Harlem', 'SoHo', 'Williamsburg', 'Astoria'],
      },
      los_angeles: {
        name: 'Los Angeles',
        neighborhoods: ['Hollywood', 'Beverly Hills', 'Santa Monica', 'Venice', 'Downtown', 'Silver Lake', 'Koreatown', 'Culver City'],
      },
      houston: {
        name: 'Houston',
        neighborhoods: ['Downtown', 'Midtown', 'Heights', 'Montrose', 'River Oaks', 'Galleria', 'Third Ward', 'Sugar Land'],
      },
      atlanta: {
        name: 'Atlanta',
        neighborhoods: ['Buckhead', 'Midtown', 'Downtown', 'Decatur', 'East Atlanta', 'West End', 'Sandy Springs', 'Marietta'],
      },
    },
  },
  GB: {
    name: 'United Kingdom',
    flag: '\ud83c\uddec\ud83c\udde7',
    dialingCode: '+44',
    currencyCode: 'GBP',
    currencySymbol: '\u00a3',
    currencyLocale: 'en-GB',
    paymentGateway: 'stripe',
    phoneDigits: 10,
    phonePattern: /^7\d{9}$/,
    phonePlaceholder: '7911123456',
    cities: {
      london: {
        name: 'London',
        neighborhoods: ['Shoreditch', 'Brixton', 'Peckham', 'Camden', 'Hackney', 'Dalston', 'Tottenham', 'Lewisham'],
      },
      manchester: {
        name: 'Manchester',
        neighborhoods: ['Northern Quarter', 'Chorlton', 'Didsbury', 'Ancoats', 'Rusholme', 'Moss Side', 'Salford', 'Withington'],
      },
      birmingham: {
        name: 'Birmingham',
        neighborhoods: ['City Centre', 'Edgbaston', 'Moseley', 'Handsworth', 'Erdington', 'Selly Oak', 'Aston', 'Digbeth'],
      },
    },
  },
  CA: {
    name: 'Canada',
    flag: '\ud83c\udde8\ud83c\udde6',
    dialingCode: '+1',
    currencyCode: 'CAD',
    currencySymbol: 'CA$',
    currencyLocale: 'en-CA',
    paymentGateway: 'stripe',
    phoneDigits: 10,
    phonePattern: /^[2-9]\d{9}$/,
    phonePlaceholder: '4165551234',
    cities: {
      toronto: {
        name: 'Toronto',
        neighborhoods: ['Downtown', 'Scarborough', 'North York', 'Etobicoke', 'Brampton', 'Mississauga', 'Yorkville', 'Liberty Village'],
      },
      calgary: {
        name: 'Calgary',
        neighborhoods: ['Downtown', 'Beltline', 'Kensington', 'Inglewood', 'Bridgeland', 'Mission', 'Bowness', 'NE Calgary'],
      },
      vancouver: {
        name: 'Vancouver',
        neighborhoods: ['Downtown', 'Kitsilano', 'Gastown', 'Mount Pleasant', 'Commercial Drive', 'Burnaby', 'Richmond', 'Surrey'],
      },
    },
  },
  GH: {
    name: 'Ghana',
    flag: '\ud83c\uddec\ud83c\udded',
    dialingCode: '+233',
    currencyCode: 'GHS',
    currencySymbol: 'GH\u20b5',
    currencyLocale: 'en-GH',
    paymentGateway: 'paystack',
    phoneDigits: 9,
    phonePattern: /^[2-9]\d{8}$/,
    phonePlaceholder: '241234567',
    cities: {
      accra: {
        name: 'Accra',
        neighborhoods: ['East Legon', 'Osu', 'Labone', 'Airport Residential', 'Cantonments', 'Dzorwulu', 'Spintex', 'Madina'],
      },
      kumasi: {
        name: 'Kumasi',
        neighborhoods: ['Adum', 'Bantama', 'Ashtown', 'Ahodwo', 'Danyame', 'Nhyiaeso', 'Suame', 'Tafo'],
      },
      tema: {
        name: 'Tema',
        neighborhoods: ['Community 1', 'Community 5', 'Community 25', 'Sakumono', 'Nungua', 'Kpone', 'Ashaiman', 'Baatsona'],
      },
    },
  },
};

// ── Per-Country Pricing ──

// Display-only plan prices for when the live country prices are not loaded. Merchant-facing price and
// fee text reads the live settings (/api/public/pricing, loadPlatformSettings) instead; see waaiioFeeWords.
// Gateway fees are separate (Stripe: 2.9%+$0.30, Paystack: 1.5%+₦100)
// Total cost to business = waaiio fee + gateway fee
// No flat fee component — percentage only
const COUNTRY_PRICING: Record<string, Record<SubscriptionTier, { price: number; feeFlat: number }>> = {
  NG: { free: { price: 0, feeFlat: 0 }, growth: { price: 49_000, feeFlat: 0 }, business: { price: 99_000, feeFlat: 0 } },
  US: { free: { price: 0, feeFlat: 0 }, growth: { price: 49, feeFlat: 0 }, business: { price: 89.99, feeFlat: 0 } },
  GB: { free: { price: 0, feeFlat: 0 }, growth: { price: 30, feeFlat: 0 }, business: { price: 80, feeFlat: 0 } },
  CA: { free: { price: 0, feeFlat: 0 }, growth: { price: 49, feeFlat: 0 }, business: { price: 89.99, feeFlat: 0 } },
  GH: { free: { price: 0, feeFlat: 0 }, growth: { price: 450, feeFlat: 0 }, business: { price: 900, feeFlat: 0 } },
};

// ── Business Categories ──
export const BUSINESS_CATEGORIES: Array<{
  key: BusinessCategoryKey;
  label: string;
  icon: string;
  flow: FlowType;
  group: string;
}> = [
  // ── Beauty & Wellness ──
  { key: 'salon', label: 'Hair Salon', icon: '💇', flow: 'scheduling', group: 'Beauty & Wellness' },
  { key: 'barber', label: 'Barbershop', icon: '💈', flow: 'scheduling', group: 'Beauty & Wellness' },
  { key: 'spa', label: 'Spa', icon: '🧖', flow: 'scheduling', group: 'Beauty & Wellness' },
  { key: 'tattoo', label: 'Tattoo Studio', icon: '🎨', flow: 'scheduling', group: 'Beauty & Wellness' },
  { key: 'nail_tech', label: 'Nail Tech', icon: '💅', flow: 'scheduling', group: 'Beauty & Wellness' },
  { key: 'mua', label: 'Makeup Artist', icon: '💄', flow: 'scheduling', group: 'Beauty & Wellness' },
  { key: 'lash_tech', label: 'Lash Tech', icon: '👁️', flow: 'scheduling', group: 'Beauty & Wellness' },
  { key: 'medspa', label: 'Med Spa', icon: '💉', flow: 'scheduling', group: 'Beauty & Wellness' },
  { key: 'waxing', label: 'Waxing Studio', icon: '✨', flow: 'scheduling', group: 'Beauty & Wellness' },

  // ── Health & Medical ──
  { key: 'clinic', label: 'Clinic / Hospital', icon: '🏥', flow: 'scheduling', group: 'Health & Medical' },
  { key: 'dental', label: 'Dental Clinic', icon: '🦷', flow: 'scheduling', group: 'Health & Medical' },
  { key: 'veterinary', label: 'Veterinary', icon: '🐾', flow: 'scheduling', group: 'Health & Medical' },
  { key: 'therapy', label: 'Therapy & Counseling', icon: '🧠', flow: 'scheduling', group: 'Health & Medical' },
  { key: 'optician', label: 'Optician / Eye Care', icon: '👓', flow: 'scheduling', group: 'Health & Medical' },
  { key: 'physiotherapy', label: 'Physiotherapy', icon: '🦴', flow: 'scheduling', group: 'Health & Medical' },

  // ── Food & Dining ──
  { key: 'restaurant', label: 'Restaurant', icon: '🍽️', flow: 'scheduling', group: 'Food & Dining' },
  { key: 'cafe', label: 'Cafe / Coffee Shop', icon: '☕', flow: 'scheduling', group: 'Food & Dining' },
  { key: 'bar', label: 'Bar', icon: '🍸', flow: 'scheduling', group: 'Food & Dining' },
  { key: 'lounge', label: 'Lounge', icon: '🥂', flow: 'scheduling', group: 'Food & Dining' },
  { key: 'bakery', label: 'Bakery', icon: '🧁', flow: 'ordering', group: 'Food & Dining' },
  { key: 'catering', label: 'Catering', icon: '🍳', flow: 'ordering', group: 'Food & Dining' },
  { key: 'food_truck', label: 'Food Truck', icon: '🚚', flow: 'ordering', group: 'Food & Dining' },

  // ── Delivery & Retail ──
  { key: 'shop', label: 'Shop / Retail', icon: '🛍️', flow: 'ordering', group: 'Delivery & Retail' },
  { key: 'food_delivery', label: 'Food Delivery', icon: '🛵', flow: 'ordering', group: 'Delivery & Retail' },
  { key: 'pharmacy', label: 'Pharmacy', icon: '💊', flow: 'ordering', group: 'Delivery & Retail' },
  { key: 'supermarket', label: 'Supermarket / Grocery', icon: '🏬', flow: 'ordering', group: 'Delivery & Retail' },
  { key: 'tailor', label: 'Tailor & Fashion', icon: '✂️', flow: 'ordering', group: 'Delivery & Retail' },
  { key: 'printing', label: 'Printing & Signage', icon: '🖨️', flow: 'ordering', group: 'Delivery & Retail' },

  // ── Home & Auto Services ──
  { key: 'laundry', label: 'Laundry & Dry Cleaning', icon: '👔', flow: 'scheduling', group: 'Home & Auto Services' },
  { key: 'car_wash', label: 'Car Wash', icon: '🚿', flow: 'scheduling', group: 'Home & Auto Services' },
  { key: 'mechanic', label: 'Auto Mechanic', icon: '🔧', flow: 'scheduling', group: 'Home & Auto Services' },
  { key: 'cleaning', label: 'Cleaning Services', icon: '🧹', flow: 'scheduling', group: 'Home & Auto Services' },
  { key: 'plumber', label: 'Plumber', icon: '🔌', flow: 'scheduling', group: 'Home & Auto Services' },
  { key: 'pest_control', label: 'Pest Control', icon: '🐜', flow: 'scheduling', group: 'Home & Auto Services' },
  { key: 'handyman', label: 'Handyman', icon: '🛠️', flow: 'scheduling', group: 'Home & Auto Services' },
  { key: 'hvac', label: 'HVAC', icon: '❄️', flow: 'scheduling', group: 'Home & Auto Services' },
  { key: 'landscaping', label: 'Landscaping', icon: '🌿', flow: 'scheduling', group: 'Home & Auto Services' },
  { key: 'electrician', label: 'Electrician', icon: '⚡', flow: 'scheduling', group: 'Home & Auto Services' },

  // ── Professional Services ──
  { key: 'consultant', label: 'Professional Services', icon: '💼', flow: 'scheduling', group: 'Professional Services' },
  { key: 'legal', label: 'Legal / Notary', icon: '⚖️', flow: 'scheduling', group: 'Professional Services' },
  { key: 'accounting', label: 'Accounting & Tax', icon: '📊', flow: 'scheduling', group: 'Professional Services' },
  { key: 'travel_agency', label: 'Travel Agency', icon: '✈️', flow: 'scheduling', group: 'Professional Services' },
  { key: 'coworking', label: 'Coworking Space', icon: '🏢', flow: 'scheduling', group: 'Professional Services' },
  { key: 'security', label: 'Security Services', icon: '🛡️', flow: 'scheduling', group: 'Professional Services' },

  // ── Hospitality ──
  { key: 'hotel', label: 'Hotel & Lodge', icon: '🛏️', flow: 'reservation', group: 'Hospitality' },
  { key: 'shortlet', label: 'Short-term Rental', icon: '🏘️', flow: 'reservation', group: 'Hospitality' },
  { key: 'car_rental', label: 'Car Rental', icon: '🚙', flow: 'reservation', group: 'Hospitality' },

  // ── Events & Entertainment ──
  { key: 'events', label: 'Events & Ticketing', icon: '🎪', flow: 'ticketing', group: 'Events & Entertainment' },
  { key: 'event_services', label: 'Event Services & Rentals', icon: '🎉', flow: 'scheduling', group: 'Events & Entertainment' },
  { key: 'cinema', label: 'Cinema', icon: '🎬', flow: 'ticketing', group: 'Events & Entertainment' },
  { key: 'music_studio', label: 'Music / Recording Studio', icon: '🎵', flow: 'scheduling', group: 'Events & Entertainment' },

  // ── Faith & Community ──
  { key: 'church', label: 'Church', icon: '⛪', flow: 'scheduling', group: 'Faith & Community' },
  { key: 'mosque', label: 'Mosque', icon: '🕌', flow: 'scheduling', group: 'Faith & Community' },
  { key: 'ngo', label: 'NGO / Charity', icon: '🤝', flow: 'payment', group: 'Faith & Community' },
  { key: 'crowdfunding_org', label: 'Crowdfunding', icon: '❤️', flow: 'payment', group: 'Faith & Community' },

  // ── Fitness ──
  { key: 'gym', label: 'Gym / Fitness', icon: '🏋️', flow: 'scheduling', group: 'Fitness' },
  { key: 'yoga', label: 'Yoga Studio', icon: '🧘', flow: 'scheduling', group: 'Fitness' },
  { key: 'pilates', label: 'Pilates Studio', icon: '🤸', flow: 'scheduling', group: 'Fitness' },
  { key: 'dance', label: 'Dance Studio', icon: '💃', flow: 'scheduling', group: 'Fitness' },
  { key: 'martial_arts', label: 'Martial Arts', icon: '🥋', flow: 'scheduling', group: 'Fitness' },
  { key: 'bootcamp', label: 'Bootcamp / CrossFit', icon: '🔥', flow: 'scheduling', group: 'Fitness' },

  // ── Transport & Logistics ──
  { key: 'taxi', label: 'Taxi & Ride-Hailing', icon: '🚕', flow: 'payment', group: 'Transport & Logistics' },
  { key: 'transport', label: 'Transport', icon: '🚌', flow: 'ticketing', group: 'Transport & Logistics' },
  { key: 'logistics', label: 'Logistics & Shipping', icon: '📦', flow: 'ordering', group: 'Transport & Logistics' },
  { key: 'courier', label: 'Courier / Delivery', icon: '🏍️', flow: 'ordering', group: 'Transport & Logistics' },
  { key: 'moving', label: 'Moving Company', icon: '🚛', flow: 'scheduling', group: 'Transport & Logistics' },
  { key: 'bus', label: 'Bus / Train', icon: '🚆', flow: 'ticketing', group: 'Transport & Logistics' },

  // ── Education & Training ──
  { key: 'school', label: 'School', icon: '🎓', flow: 'payment', group: 'Education & Training' },
  { key: 'tutor', label: 'Tutor & Coaching', icon: '📚', flow: 'scheduling', group: 'Education & Training' },
  { key: 'driving_school', label: 'Driving School', icon: '🚗', flow: 'scheduling', group: 'Education & Training' },
  { key: 'language_school', label: 'Language School', icon: '🌍', flow: 'scheduling', group: 'Education & Training' },
  { key: 'training_academy', label: 'Training Academy', icon: '🏫', flow: 'scheduling', group: 'Education & Training' },
  { key: 'daycare', label: 'Daycare / Creche', icon: '👶', flow: 'payment', group: 'Education & Training' },

  // ── Pet Services ──
  { key: 'pet_grooming', label: 'Pet Grooming', icon: '🐕', flow: 'scheduling', group: 'Pet Services' },
  { key: 'dog_walking', label: 'Dog Walking', icon: '🦮', flow: 'scheduling', group: 'Pet Services' },
  { key: 'pet_boarding', label: 'Pet Boarding', icon: '🏠', flow: 'scheduling', group: 'Pet Services' },
  { key: 'pet_training', label: 'Pet Training', icon: '🐾', flow: 'scheduling', group: 'Pet Services' },

  // ── Creative & Media ──
  { key: 'photographer', label: 'Photographer', icon: '📷', flow: 'scheduling', group: 'Creative & Media' },
  { key: 'videographer', label: 'Videographer', icon: '🎥', flow: 'scheduling', group: 'Creative & Media' },
  { key: 'dj', label: 'DJ', icon: '🎧', flow: 'scheduling', group: 'Creative & Media' },
  { key: 'graphic_designer', label: 'Graphic Designer', icon: '🎨', flow: 'scheduling', group: 'Creative & Media' },
  { key: 'content_creator', label: 'Content Creator', icon: '📱', flow: 'scheduling', group: 'Creative & Media' },

  // ── Real Estate & Property ──
  { key: 'real_estate', label: 'Real Estate', icon: '🏠', flow: 'scheduling', group: 'Real Estate & Property' },
  { key: 'property_manager', label: 'Property Manager', icon: '🏗️', flow: 'scheduling', group: 'Real Estate & Property' },
  { key: 'mortgage_broker', label: 'Mortgage Broker', icon: '🏦', flow: 'scheduling', group: 'Real Estate & Property' },

  // ── Government & Public ──
  { key: 'government', label: 'Government & Utilities', icon: '🏛️', flow: 'payment', group: 'Government & Public' },
  { key: 'car_park', label: 'Parking', icon: '🅿️', flow: 'payment', group: 'Government & Public' },

  // ── Other ──
  { key: 'funeral', label: 'Funeral Services', icon: '🌺', flow: 'payment', group: 'Other' },
  { key: 'other', label: 'Other (Custom)', icon: '✨', flow: 'scheduling', group: 'Other' },
];

// ── Category → Flow Map ──
export const CATEGORY_FLOW_MAP: Record<BusinessCategoryKey, FlowType> = Object.fromEntries(
  BUSINESS_CATEGORIES.map(c => [c.key, c.flow])
) as Record<BusinessCategoryKey, FlowType>;

// ── Per-Category Labels ──
export const RESERVATION_CATEGORIES: BusinessCategoryKey[] = ['shortlet', 'hotel', 'car_rental'];

export const CATEGORY_LABELS: Record<BusinessCategoryKey, {
  entityName: string;
  entityNamePlural: string;
  actionVerb: string;
  confirmationEmoji: string;
  receiptTitle: string;
  quantityLabel: string;
  personLabel: string;
  personLabelPlural: string;
  hiddenStatuses: string[];
  serviceName: string;
  serviceNamePlural: string;
  namePlaceholder: string;
  defaultHasPrice: boolean;
  propertyName?: string;
  propertyNamePlural?: string;
  appointmentName?: string;
  appointmentNamePlural?: string;
}> = {
  restaurant: { entityName: 'reservation', entityNamePlural: 'reservations', actionVerb: 'Book', confirmationEmoji: '🍽️', receiptTitle: 'Booking Confirmed', quantityLabel: 'guests', personLabel: 'Guest', personLabelPlural: 'Guests', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Table Reservation, Private Dining', defaultHasPrice: true },
  barber: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '💈', receiptTitle: 'Appointment Confirmed', quantityLabel: 'people', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Haircut, Beard Trim', defaultHasPrice: true, appointmentName: 'Appointment', appointmentNamePlural: 'Appointments' },
  spa: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '🧖', receiptTitle: 'Appointment Confirmed', quantityLabel: 'people', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Full Body Massage, Facial', defaultHasPrice: true },
  salon: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '💇', receiptTitle: 'Appointment Confirmed', quantityLabel: 'people', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Haircut & Styling, Braiding', defaultHasPrice: true },
  gym: { entityName: 'session', entityNamePlural: 'sessions', actionVerb: 'Book', confirmationEmoji: '🏋️', receiptTitle: 'Session Confirmed', quantityLabel: 'people', personLabel: 'Member', personLabelPlural: 'Members', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Personal Training, Group Class', defaultHasPrice: true },
  clinic: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '🏥', receiptTitle: 'Appointment Confirmed', quantityLabel: 'patients', personLabel: 'Patient', personLabelPlural: 'Patients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Consultation, Check-up', defaultHasPrice: true },
  consultant: { entityName: 'consultation', entityNamePlural: 'consultations', actionVerb: 'Book', confirmationEmoji: '💼', receiptTitle: 'Consultation Confirmed', quantityLabel: 'attendees', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Strategy Session, Advisory', defaultHasPrice: true },
  church: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '⛪', receiptTitle: 'Appointment Confirmed', quantityLabel: 'guests', personLabel: 'Member', personLabelPlural: 'Members', hiddenStatuses: ['no_show'], serviceName: 'Appointment', serviceNamePlural: 'Appointments', namePlaceholder: 'e.g. Counseling Session, Meeting with Pastor, Prayer Request', defaultHasPrice: true },
  mosque: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '🕌', receiptTitle: 'Appointment Confirmed', quantityLabel: 'guests', personLabel: 'Member', personLabelPlural: 'Members', hiddenStatuses: ['no_show'], serviceName: 'Appointment', serviceNamePlural: 'Appointments', namePlaceholder: 'e.g. Counseling, Nikah Consultation, Quran Class', defaultHasPrice: true },
  school: { entityName: 'payment', entityNamePlural: 'payments', actionVerb: 'Pay', confirmationEmoji: '🎓', receiptTitle: 'Payment Received', quantityLabel: 'amount', personLabel: 'Student', personLabelPlural: 'Students', hiddenStatuses: ['no_show', 'in_progress', 'confirmed'], serviceName: 'Fee Category', serviceNamePlural: 'Fee Categories', namePlaceholder: 'e.g. School Fees, PTA Dues, Exam Fees', defaultHasPrice: false },
  ngo: { entityName: 'donation', entityNamePlural: 'donations', actionVerb: 'Donate', confirmationEmoji: '🤝', receiptTitle: 'Donation Received', quantityLabel: 'amount', personLabel: 'Donor', personLabelPlural: 'Donors', hiddenStatuses: ['no_show', 'in_progress', 'confirmed'], serviceName: 'Program', serviceNamePlural: 'Programs', namePlaceholder: 'e.g. Education Fund, Community Outreach', defaultHasPrice: false },
  shop: { entityName: 'order', entityNamePlural: 'orders', actionVerb: 'Order', confirmationEmoji: '🛍️', receiptTitle: 'Order Confirmed', quantityLabel: 'items', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Product', serviceNamePlural: 'Products', namePlaceholder: 'e.g. T-Shirt, Gift Box', defaultHasPrice: true },
  food_delivery: { entityName: 'order', entityNamePlural: 'orders', actionVerb: 'Order', confirmationEmoji: '🛵', receiptTitle: 'Order Confirmed', quantityLabel: 'items', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Menu Item', serviceNamePlural: 'Menu Items', namePlaceholder: 'e.g. Jollof Rice, Shawarma', defaultHasPrice: true },
  events: { entityName: 'ticket', entityNamePlural: 'tickets', actionVerb: 'Buy', confirmationEmoji: '🎪', receiptTitle: 'Tickets Confirmed', quantityLabel: 'tickets', personLabel: 'Attendee', personLabelPlural: 'Attendees', hiddenStatuses: ['no_show', 'in_progress'], serviceName: 'Event', serviceNamePlural: 'Events', namePlaceholder: 'e.g. Concert, Workshop', defaultHasPrice: true },
  event_services: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '🎉', receiptTitle: 'Booking Confirmed', quantityLabel: 'units', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Photo Booth, DJ, Decor, Catering', defaultHasPrice: true },
  transport: { entityName: 'ticket', entityNamePlural: 'tickets', actionVerb: 'Buy', confirmationEmoji: '🚌', receiptTitle: 'Ticket Confirmed', quantityLabel: 'seats', personLabel: 'Attendee', personLabelPlural: 'Attendees', hiddenStatuses: ['no_show', 'in_progress'], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Lagos–Abuja, Express Route', defaultHasPrice: true },
  cinema: { entityName: 'ticket', entityNamePlural: 'tickets', actionVerb: 'Buy', confirmationEmoji: '🎬', receiptTitle: 'Ticket Confirmed', quantityLabel: 'seats', personLabel: 'Attendee', personLabelPlural: 'Attendees', hiddenStatuses: ['no_show', 'in_progress'], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Regular, VIP, IMAX', defaultHasPrice: true },
  // ── New Categories ──
  car_park: { entityName: 'parking', entityNamePlural: 'parking passes', actionVerb: 'Pay', confirmationEmoji: '🅿️', receiptTitle: 'Parking Paid', quantityLabel: 'vehicles', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: ['no_show', 'in_progress', 'confirmed'], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Hourly Parking, Monthly Pass', defaultHasPrice: true },
  tattoo: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '🎨', receiptTitle: 'Appointment Confirmed', quantityLabel: 'sessions', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Small Tattoo, Cover-up', defaultHasPrice: true },
  real_estate: { entityName: 'viewing', entityNamePlural: 'viewings', actionVerb: 'Book', confirmationEmoji: '🏠', receiptTitle: 'Viewing Confirmed', quantityLabel: 'viewings', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Property Viewing, Consultation', defaultHasPrice: true },
  travel_agency: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '✈️', receiptTitle: 'Booking Confirmed', quantityLabel: 'travelers', personLabel: 'Traveler', personLabelPlural: 'Travelers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Travel Consultation, Visa Assist', defaultHasPrice: true },
  logistics: { entityName: 'shipment', entityNamePlural: 'shipments', actionVerb: 'Order', confirmationEmoji: '🚚', receiptTitle: 'Shipment Confirmed', quantityLabel: 'packages', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Same-day Delivery, Interstate', defaultHasPrice: true },
  taxi: { entityName: 'ride', entityNamePlural: 'rides', actionVerb: 'Pay', confirmationEmoji: '🚕', receiptTitle: 'Ride Payment', quantityLabel: 'rides', personLabel: 'Rider', personLabelPlural: 'Riders', hiddenStatuses: ['no_show', 'in_progress', 'confirmed'], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. City Ride, Airport Transfer', defaultHasPrice: false },
  government: { entityName: 'payment', entityNamePlural: 'payments', actionVerb: 'Pay', confirmationEmoji: '🏛️', receiptTitle: 'Payment Received', quantityLabel: 'amount', personLabel: 'Citizen', personLabelPlural: 'Citizens', hiddenStatuses: ['no_show', 'in_progress', 'confirmed'], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Utility Bill, Application Fee', defaultHasPrice: false },
  instagram_vendor: { entityName: 'order', entityNamePlural: 'orders', actionVerb: 'Order', confirmationEmoji: '🛒', receiptTitle: 'Order Confirmed', quantityLabel: 'items', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Product', serviceNamePlural: 'Products', namePlaceholder: 'e.g. Custom Order, Bundle Deal', defaultHasPrice: true },
  crowdfunding_org: { entityName: 'donation', entityNamePlural: 'donations', actionVerb: 'Donate', confirmationEmoji: '❤️', receiptTitle: 'Donation Received', quantityLabel: 'amount', personLabel: 'Donor', personLabelPlural: 'Donors', hiddenStatuses: ['no_show', 'in_progress', 'confirmed'], serviceName: 'Campaign', serviceNamePlural: 'Campaigns', namePlaceholder: 'e.g. Medical Fund, Community Project', defaultHasPrice: false },
  laundry: { entityName: 'pickup', entityNamePlural: 'pickups', actionVerb: 'Book', confirmationEmoji: '👔', receiptTitle: 'Pickup Confirmed', quantityLabel: 'items', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Wash & Fold, Dry Cleaning', defaultHasPrice: true },
  veterinary: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '🐾', receiptTitle: 'Appointment Confirmed', quantityLabel: 'pets', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Consultation, Vaccination', defaultHasPrice: true },
  dental: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '🦷', receiptTitle: 'Appointment Confirmed', quantityLabel: 'patients', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Check-up, Cleaning, Filling', defaultHasPrice: true },
  coworking: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '🏢', receiptTitle: 'Space Booked', quantityLabel: 'desks', personLabel: 'Member', personLabelPlural: 'Members', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Hot Desk, Private Office', defaultHasPrice: true },
  tutor: { entityName: 'session', entityNamePlural: 'sessions', actionVerb: 'Book', confirmationEmoji: '📚', receiptTitle: 'Session Confirmed', quantityLabel: 'students', personLabel: 'Student', personLabelPlural: 'Students', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Private Lesson, Group Session', defaultHasPrice: true },
  photographer: { entityName: 'session', entityNamePlural: 'sessions', actionVerb: 'Book', confirmationEmoji: '📷', receiptTitle: 'Session Confirmed', quantityLabel: 'sessions', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Portrait Session, Event Coverage', defaultHasPrice: true },
  mall_vendor: { entityName: 'order', entityNamePlural: 'orders', actionVerb: 'Order', confirmationEmoji: '🏪', receiptTitle: 'Order Confirmed', quantityLabel: 'items', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Product', serviceNamePlural: 'Products', namePlaceholder: 'e.g. Perfume, Accessories', defaultHasPrice: true },
  pharmacy: { entityName: 'order', entityNamePlural: 'orders', actionVerb: 'Order', confirmationEmoji: '💊', receiptTitle: 'Order Confirmed', quantityLabel: 'items', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Product', serviceNamePlural: 'Products', namePlaceholder: 'e.g. Prescription, OTC Medicine', defaultHasPrice: true },
  hotel: { entityName: 'reservation', entityNamePlural: 'reservations', actionVerb: 'Book', confirmationEmoji: '🛏️', receiptTitle: 'Reservation Confirmed', quantityLabel: 'nights', personLabel: 'Guest', personLabelPlural: 'Guests', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Standard Room, Deluxe Suite', defaultHasPrice: true, propertyName: 'Room', propertyNamePlural: 'Rooms' },
  car_wash: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '🚿', receiptTitle: 'Booking Confirmed', quantityLabel: 'vehicles', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Basic Wash, Full Detail', defaultHasPrice: true },
  catering: { entityName: 'order', entityNamePlural: 'orders', actionVerb: 'Order', confirmationEmoji: '🍳', receiptTitle: 'Order Confirmed', quantityLabel: 'servings', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Party Package, Corporate Lunch', defaultHasPrice: true },
  funeral: { entityName: 'service', entityNamePlural: 'services', actionVerb: 'Pay', confirmationEmoji: '🌺', receiptTitle: 'Payment Received', quantityLabel: 'amount', personLabel: 'Family', personLabelPlural: 'Families', hiddenStatuses: ['no_show', 'in_progress', 'confirmed'], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Service Fee, Memorial Contribution', defaultHasPrice: false },
  tailor: { entityName: 'order', entityNamePlural: 'orders', actionVerb: 'Order', confirmationEmoji: '✂️', receiptTitle: 'Order Confirmed', quantityLabel: 'items', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Custom Suit, Alteration', defaultHasPrice: true },
  shortlet: { entityName: 'stay', entityNamePlural: 'stays', actionVerb: 'Book a Stay', confirmationEmoji: '🏘️', receiptTitle: 'Reservation Confirmed', quantityLabel: 'guests', personLabel: 'Guest', personLabelPlural: 'Guests', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Cleaning, Tour Guide', defaultHasPrice: true, propertyName: 'Apartment', propertyNamePlural: 'Apartments' },
  nail_tech: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '💅', receiptTitle: 'Appointment Confirmed', quantityLabel: 'people', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Gel Nails, Pedicure, Nail Art', defaultHasPrice: true },
  mua: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '💄', receiptTitle: 'Appointment Confirmed', quantityLabel: 'people', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Bridal Makeup, Photoshoot, Glow Up', defaultHasPrice: true },
  pet_grooming: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '🐕', receiptTitle: 'Appointment Confirmed', quantityLabel: 'pets', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Full Groom, Bath & Brush, Nail Trim', defaultHasPrice: true },
  therapy: { entityName: 'session', entityNamePlural: 'sessions', actionVerb: 'Book', confirmationEmoji: '🧠', receiptTitle: 'Session Confirmed', quantityLabel: 'people', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: ['no_show'], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Individual Session, Couples Therapy', defaultHasPrice: true },
  bakery: { entityName: 'order', entityNamePlural: 'orders', actionVerb: 'Order', confirmationEmoji: '🧁', receiptTitle: 'Order Confirmed', quantityLabel: 'items', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Product', serviceNamePlural: 'Products', namePlaceholder: 'e.g. Custom Cake, Pastries, Bread', defaultHasPrice: true },
  mechanic: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '🔧', receiptTitle: 'Appointment Confirmed', quantityLabel: 'vehicles', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Oil Change, Brake Service, Diagnostics', defaultHasPrice: true },
  cleaning: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '🧹', receiptTitle: 'Booking Confirmed', quantityLabel: 'rooms', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Home Deep Clean, Office Cleaning', defaultHasPrice: true },
  plumber: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '🔌', receiptTitle: 'Booking Confirmed', quantityLabel: 'jobs', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Pipe Repair, Electrical Wiring, Installation', defaultHasPrice: true },
  pest_control: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '🐜', receiptTitle: 'Booking Confirmed', quantityLabel: 'properties', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Fumigation, Termite Treatment', defaultHasPrice: true },
  driving_school: { entityName: 'lesson', entityNamePlural: 'lessons', actionVerb: 'Book', confirmationEmoji: '🚗', receiptTitle: 'Lesson Confirmed', quantityLabel: 'students', personLabel: 'Student', personLabelPlural: 'Students', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Beginner Lesson, Highway Practice, Test Prep', defaultHasPrice: true },
  music_studio: { entityName: 'session', entityNamePlural: 'sessions', actionVerb: 'Book', confirmationEmoji: '🎵', receiptTitle: 'Session Confirmed', quantityLabel: 'people', personLabel: 'Student', personLabelPlural: 'Students', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Guitar Lesson, Studio Rehearsal, Dance Class', defaultHasPrice: true },
  legal: { entityName: 'consultation', entityNamePlural: 'consultations', actionVerb: 'Book', confirmationEmoji: '⚖️', receiptTitle: 'Consultation Confirmed', quantityLabel: 'attendees', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Legal Consultation, Notarization, Contract Review', defaultHasPrice: true },
  daycare: { entityName: 'payment', entityNamePlural: 'payments', actionVerb: 'Pay', confirmationEmoji: '👶', receiptTitle: 'Payment Received', quantityLabel: 'children', personLabel: 'Parent', personLabelPlural: 'Parents', hiddenStatuses: ['no_show', 'in_progress', 'confirmed'], serviceName: 'Fee Category', serviceNamePlural: 'Fee Categories', namePlaceholder: 'e.g. Monthly Fee, After-School, Holiday Camp', defaultHasPrice: false },
  printing: { entityName: 'order', entityNamePlural: 'orders', actionVerb: 'Order', confirmationEmoji: '🖨️', receiptTitle: 'Order Confirmed', quantityLabel: 'items', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Product', serviceNamePlural: 'Products', namePlaceholder: 'e.g. Business Cards, Banner, T-Shirt Print', defaultHasPrice: true },
  car_rental: { entityName: 'reservation', entityNamePlural: 'reservations', actionVerb: 'Book', confirmationEmoji: '🚙', receiptTitle: 'Reservation Confirmed', quantityLabel: 'vehicles', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Chauffeur, Airport Shuttle', defaultHasPrice: true, propertyName: 'Vehicle', propertyNamePlural: 'Vehicles' },
  supermarket: { entityName: 'order', entityNamePlural: 'orders', actionVerb: 'Order', confirmationEmoji: '🛒', receiptTitle: 'Order Confirmed', quantityLabel: 'items', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Product', serviceNamePlural: 'Products', namePlaceholder: 'e.g. Groceries, Household Items', defaultHasPrice: true },
  security: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '🛡️', receiptTitle: 'Booking Confirmed', quantityLabel: 'guards', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Event Security, CCTV Installation', defaultHasPrice: true },
  accounting: { entityName: 'consultation', entityNamePlural: 'consultations', actionVerb: 'Book', confirmationEmoji: '📊', receiptTitle: 'Consultation Confirmed', quantityLabel: 'attendees', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Tax Filing, Bookkeeping, Advisory', defaultHasPrice: true },
  // ── New: Food & Dining ──
  cafe: { entityName: 'reservation', entityNamePlural: 'reservations', actionVerb: 'Book', confirmationEmoji: '☕', receiptTitle: 'Booking Confirmed', quantityLabel: 'guests', personLabel: 'Guest', personLabelPlural: 'Guests', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Table Reservation, Private Event', defaultHasPrice: true },
  bar: { entityName: 'reservation', entityNamePlural: 'reservations', actionVerb: 'Book', confirmationEmoji: '🍸', receiptTitle: 'Booking Confirmed', quantityLabel: 'guests', personLabel: 'Guest', personLabelPlural: 'Guests', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Table Reservation, VIP Booth', defaultHasPrice: true },
  lounge: { entityName: 'reservation', entityNamePlural: 'reservations', actionVerb: 'Book', confirmationEmoji: '🥂', receiptTitle: 'Booking Confirmed', quantityLabel: 'guests', personLabel: 'Guest', personLabelPlural: 'Guests', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Lounge Reservation, VIP Section', defaultHasPrice: true },
  food_truck: { entityName: 'order', entityNamePlural: 'orders', actionVerb: 'Order', confirmationEmoji: '🚚', receiptTitle: 'Order Confirmed', quantityLabel: 'items', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Menu Item', serviceNamePlural: 'Menu Items', namePlaceholder: 'e.g. Tacos, Burgers, Smoothies', defaultHasPrice: true },
  // ── New: Fitness ──
  yoga: { entityName: 'session', entityNamePlural: 'sessions', actionVerb: 'Book', confirmationEmoji: '🧘', receiptTitle: 'Session Confirmed', quantityLabel: 'people', personLabel: 'Member', personLabelPlural: 'Members', hiddenStatuses: [], serviceName: 'Class', serviceNamePlural: 'Classes', namePlaceholder: 'e.g. Vinyasa Flow, Hot Yoga, Beginner Class', defaultHasPrice: true },
  pilates: { entityName: 'session', entityNamePlural: 'sessions', actionVerb: 'Book', confirmationEmoji: '🤸', receiptTitle: 'Session Confirmed', quantityLabel: 'people', personLabel: 'Member', personLabelPlural: 'Members', hiddenStatuses: [], serviceName: 'Class', serviceNamePlural: 'Classes', namePlaceholder: 'e.g. Mat Pilates, Reformer, Private Session', defaultHasPrice: true },
  dance: { entityName: 'session', entityNamePlural: 'sessions', actionVerb: 'Book', confirmationEmoji: '💃', receiptTitle: 'Session Confirmed', quantityLabel: 'people', personLabel: 'Member', personLabelPlural: 'Members', hiddenStatuses: [], serviceName: 'Class', serviceNamePlural: 'Classes', namePlaceholder: 'e.g. Salsa, Hip Hop, Ballet', defaultHasPrice: true },
  martial_arts: { entityName: 'session', entityNamePlural: 'sessions', actionVerb: 'Book', confirmationEmoji: '🥋', receiptTitle: 'Session Confirmed', quantityLabel: 'people', personLabel: 'Member', personLabelPlural: 'Members', hiddenStatuses: [], serviceName: 'Class', serviceNamePlural: 'Classes', namePlaceholder: 'e.g. Karate, Jiu-Jitsu, Boxing', defaultHasPrice: true },
  bootcamp: { entityName: 'session', entityNamePlural: 'sessions', actionVerb: 'Book', confirmationEmoji: '🔥', receiptTitle: 'Session Confirmed', quantityLabel: 'people', personLabel: 'Member', personLabelPlural: 'Members', hiddenStatuses: [], serviceName: 'Class', serviceNamePlural: 'Classes', namePlaceholder: 'e.g. HIIT, CrossFit, Morning Bootcamp', defaultHasPrice: true },
  // ── New: Transport & Logistics ──
  courier: { entityName: 'delivery', entityNamePlural: 'deliveries', actionVerb: 'Order', confirmationEmoji: '🏍️', receiptTitle: 'Delivery Confirmed', quantityLabel: 'packages', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Same-day Delivery, Express', defaultHasPrice: true },
  moving: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '🚛', receiptTitle: 'Booking Confirmed', quantityLabel: 'jobs', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Local Move, Long-distance, Packing', defaultHasPrice: true },
  bus: { entityName: 'ticket', entityNamePlural: 'tickets', actionVerb: 'Buy', confirmationEmoji: '🚆', receiptTitle: 'Ticket Confirmed', quantityLabel: 'seats', personLabel: 'Passenger', personLabelPlural: 'Passengers', hiddenStatuses: ['no_show', 'in_progress'], serviceName: 'Route', serviceNamePlural: 'Routes', namePlaceholder: 'e.g. City Express, Interstate Route', defaultHasPrice: true },
  // ── New: Education & Training ──
  language_school: { entityName: 'session', entityNamePlural: 'sessions', actionVerb: 'Book', confirmationEmoji: '🌍', receiptTitle: 'Session Confirmed', quantityLabel: 'students', personLabel: 'Student', personLabelPlural: 'Students', hiddenStatuses: [], serviceName: 'Course', serviceNamePlural: 'Courses', namePlaceholder: 'e.g. English, French, Spanish', defaultHasPrice: true },
  training_academy: { entityName: 'session', entityNamePlural: 'sessions', actionVerb: 'Book', confirmationEmoji: '🏫', receiptTitle: 'Session Confirmed', quantityLabel: 'students', personLabel: 'Student', personLabelPlural: 'Students', hiddenStatuses: [], serviceName: 'Program', serviceNamePlural: 'Programs', namePlaceholder: 'e.g. Certification Course, Workshop', defaultHasPrice: true },
  // ── New: Pet Services ──
  dog_walking: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '🦮', receiptTitle: 'Booking Confirmed', quantityLabel: 'pets', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Daily Walk, Group Walk, Puppy Walk', defaultHasPrice: true },
  pet_boarding: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '🏠', receiptTitle: 'Booking Confirmed', quantityLabel: 'pets', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Overnight Stay, Daycare, Extended Stay', defaultHasPrice: true },
  pet_training: { entityName: 'session', entityNamePlural: 'sessions', actionVerb: 'Book', confirmationEmoji: '🐾', receiptTitle: 'Session Confirmed', quantityLabel: 'pets', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Obedience Training, Puppy Class', defaultHasPrice: true },
  // ── New: Creative & Media ──
  videographer: { entityName: 'session', entityNamePlural: 'sessions', actionVerb: 'Book', confirmationEmoji: '🎥', receiptTitle: 'Session Confirmed', quantityLabel: 'sessions', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Wedding Video, Music Video, Corporate', defaultHasPrice: true },
  dj: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '🎧', receiptTitle: 'Booking Confirmed', quantityLabel: 'events', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Wedding DJ, Club Night, Corporate Event', defaultHasPrice: true },
  graphic_designer: { entityName: 'project', entityNamePlural: 'projects', actionVerb: 'Book', confirmationEmoji: '🎨', receiptTitle: 'Project Confirmed', quantityLabel: 'projects', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Logo Design, Brand Identity, Flyer', defaultHasPrice: true },
  content_creator: { entityName: 'project', entityNamePlural: 'projects', actionVerb: 'Book', confirmationEmoji: '📱', receiptTitle: 'Project Confirmed', quantityLabel: 'projects', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Social Media Package, UGC, Collaboration', defaultHasPrice: true },
  // ── New: Real Estate & Property ──
  property_manager: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '🏗️', receiptTitle: 'Appointment Confirmed', quantityLabel: 'viewings', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Property Inspection, Tenant Meeting', defaultHasPrice: true },
  mortgage_broker: { entityName: 'consultation', entityNamePlural: 'consultations', actionVerb: 'Book', confirmationEmoji: '🏦', receiptTitle: 'Consultation Confirmed', quantityLabel: 'attendees', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Mortgage Consultation, Pre-Approval', defaultHasPrice: true },
  // ── New: Home & Auto Services ──
  handyman: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '🛠️', receiptTitle: 'Booking Confirmed', quantityLabel: 'jobs', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Furniture Assembly, Repairs, Installation', defaultHasPrice: true },
  hvac: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '❄️', receiptTitle: 'Booking Confirmed', quantityLabel: 'jobs', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. AC Repair, Furnace Service, Installation', defaultHasPrice: true },
  landscaping: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '🌿', receiptTitle: 'Booking Confirmed', quantityLabel: 'jobs', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Lawn Care, Garden Design, Tree Trimming', defaultHasPrice: true },
  electrician: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '⚡', receiptTitle: 'Booking Confirmed', quantityLabel: 'jobs', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Wiring, Panel Upgrade, Outlet Install', defaultHasPrice: true },
  // ── New: Beauty & Wellness ──
  medspa: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '💉', receiptTitle: 'Appointment Confirmed', quantityLabel: 'people', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Treatment', serviceNamePlural: 'Treatments', namePlaceholder: 'e.g. Botox, Filler, Laser Treatment', defaultHasPrice: true },
  lash_tech: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '👁️', receiptTitle: 'Appointment Confirmed', quantityLabel: 'people', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Lash Extensions, Lash Lift, Brow Lamination', defaultHasPrice: true },
  waxing: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '✨', receiptTitle: 'Appointment Confirmed', quantityLabel: 'people', personLabel: 'Client', personLabelPlural: 'Clients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Full Body Wax, Brazilian, Eyebrow Wax', defaultHasPrice: true },
  // ── New: Health & Medical ──
  optician: { entityName: 'appointment', entityNamePlural: 'appointments', actionVerb: 'Book', confirmationEmoji: '👓', receiptTitle: 'Appointment Confirmed', quantityLabel: 'patients', personLabel: 'Patient', personLabelPlural: 'Patients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Eye Exam, Contact Lens Fitting', defaultHasPrice: true },
  physiotherapy: { entityName: 'session', entityNamePlural: 'sessions', actionVerb: 'Book', confirmationEmoji: '🦴', receiptTitle: 'Session Confirmed', quantityLabel: 'patients', personLabel: 'Patient', personLabelPlural: 'Patients', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. Rehab Session, Sports Injury, Assessment', defaultHasPrice: true },
  other: { entityName: 'booking', entityNamePlural: 'bookings', actionVerb: 'Book', confirmationEmoji: '✅', receiptTitle: 'Booking Confirmed', quantityLabel: 'slots', personLabel: 'Customer', personLabelPlural: 'Customers', hiddenStatuses: [], serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'e.g. General Booking', defaultHasPrice: true },
};

// ── Pricing Tiers ──
export const PRICING_TIERS: Record<SubscriptionTier, {
  name: string;
  price: number | null;
  feePercentage: number;
  feeFlat: number;
  maxBookings: number;
  whitelabel: boolean;
  features: string[];
}> = {
  free: {
    name: 'Starter',
    price: 0,
    feePercentage: 3,
    feeFlat: 0,
    maxBookings: 100,
    whitelabel: false,
    features: [
      '14-day trial of Pro & Premium features',
      'Up to 100 activities/month',
      'WhatsApp automation',
      'Dashboard & analytics',
    ],
  },
  growth: {
    name: 'Pro',
    price: 49_000,
    // Fallback only, used when the live config cannot be read (lib/platformSettings buildFallback).
    // Owner fee decision 2026-12-29 (#1646): Starter 3%, Pro and Premium 0%.
    feePercentage: 0,
    feeFlat: 0,
    maxBookings: 1000,
    whitelabel: false,
    features: [
      'Up to 1,000 activities/month',
      'WhatsApp automation',
      'WhatsApp reminders',
      'Recurring payments',
      'Broadcast messages',
      'Direct bank transfer (zero gateway fees)',
    ],
  },
  business: {
    name: 'Premium',
    price: 99_000,
    feePercentage: 0,
    feeFlat: 0,
    maxBookings: Infinity,
    whitelabel: false,
    features: [
      'Unlimited activities',
      'Custom bot persona & greeting',
      'Loyalty & referral programs',
      'Queue & waitlist management',
      'Customer feedback & reviews',
      'Direct bank transfer (zero gateway fees)',
    ],
  },
};

// ── Transaction Limits per Tier (monthly, except tickets which are per-event) ──
export const TIER_TRANSACTION_LIMITS: Record<string, Record<string, number>> = {
  free: {
    bookings: 100,
    orders: 50,
    tickets_per_event: 50,
    giving: 50,
    invoices: 20,
  },
  growth: {
    bookings: 1000,
    orders: 500,
    tickets_per_event: 500,
    giving: 300,
    invoices: 100,
  },
  business: {
    bookings: -1, // unlimited
    orders: -1,
    tickets_per_event: -1,
    giving: -1,
    invoices: -1,
  },
};

// ── Broadcast Limits per Tier ──
export const BROADCAST_LIMITS: Record<SubscriptionTier, {
  maxBroadcasts: number;
  maxRecipients: number;
}> = {
  free: { maxBroadcasts: 0, maxRecipients: 0 },
  growth: { maxBroadcasts: 10, maxRecipients: 500 },
  business: { maxBroadcasts: Infinity, maxRecipients: Infinity },
};

/**
 * Whether shops see the monthly conversation cap ("Conversations x / limit") on Billing and WhatsApp
 * usage. Hidden for now (Owner, 2026-12-29: "If we can hide it without breaking anything. we might reuse
 * it later"). Display only: CONVERSATION_LIMITS, checkConversationLimit and conversation_usage counting
 * are unchanged. Set to true to show the cards again.
 */
export const SHOW_CONVERSATION_USAGE = false;

export const CONVERSATION_LIMITS: Record<SubscriptionTier, number> = {
  free: 200,
  growth: 1000,
  business: 5000,
};

// ── Tier Feature Sets (single source of truth) ──

export interface TierFeatureSet {
  marketingName: string;
  description: string;
  feePercentage: number;
  maxBookings: number;
  whitelabel: boolean;
  capabilities: string[];
  broadcastLimits: { maxBroadcasts: number; maxRecipients: number };
  highlights: string[];
}

export const TIER_FEATURES: Record<SubscriptionTier, TierFeatureSet> = {
  free: {
    marketingName: 'Starter',
    description: 'Perfect for trying out Waaiio with zero risk.',
    feePercentage: 3,
    maxBookings: 100,
    whitelabel: false,
    capabilities: ['scheduling', 'payment', 'ordering', 'ticketing', 'feedback', 'chat'],
    broadcastLimits: { maxBroadcasts: 0, maxRecipients: 0 },
    highlights: [
      '14-day trial of Pro & Premium features',
      'Up to 100 activities/month',
      'WhatsApp automation',
      'Dashboard & analytics',
    ],
  },
  growth: {
    marketingName: 'Pro',
    description: 'For growing businesses that need more volume and features.',
    feePercentage: 0,
    maxBookings: 1000,
    whitelabel: false,
    capabilities: ['scheduling', 'payment', 'ordering', 'ticketing', 'feedback', 'chat', 'reservation', 'reminders', 'loyalty', 'referral'],
    broadcastLimits: { maxBroadcasts: 10, maxRecipients: 500 },
    highlights: [
      'Everything in Starter, plus:',
      'Up to 1,000 activities/month',
      'WhatsApp reminders',
      'Recurring payments',
      'Direct bank transfer (zero gateway fees)',
      'Broadcast messages (10/mo, 500 recipients)',
    ],
  },
  business: {
    marketingName: 'Premium',
    description: 'For established businesses that want full control and branding.',
    feePercentage: 0,
    maxBookings: Infinity,
    whitelabel: false,
    capabilities: ['scheduling', 'payment', 'ordering', 'ticketing', 'feedback', 'chat', 'reservation', 'reminders', 'loyalty', 'referral', 'whatsapp_sign', 'queue', 'waitlist', 'reports', 'staff', 'crowdfunding'],
    broadcastLimits: { maxBroadcasts: Infinity, maxRecipients: Infinity },
    highlights: [
      'Everything in Pro, plus:',
      'Unlimited activities',
      'Custom bot persona & greeting',
      'Loyalty & referral programs',
      'Queue & waitlist management',
      'Customer feedback & reviews',
      'Direct bank transfer (zero gateway fees)',
      'Unlimited broadcasts',
    ],
  },
};


// ── Default Appointments per Category (calendar-based, need date+time+staff) ──
export const DEFAULT_APPOINTMENTS: Partial<Record<BusinessCategoryKey, Array<{
  name: string;
  price: number;
  price_is_variable: boolean;
  duration_minutes: number;
  deposit_amount: number;
}>>> = {
  restaurant: [{ name: 'Table Reservation', price: 0, price_is_variable: false, duration_minutes: 120, deposit_amount: 0 }],
  barber: [
    { name: 'Haircut', price: 3000, price_is_variable: false, duration_minutes: 30, deposit_amount: 0 },
    { name: 'Beard Trim', price: 1500, price_is_variable: false, duration_minutes: 15, deposit_amount: 0 },
    { name: 'Full Grooming', price: 5000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 },
  ],
  spa: [
    { name: 'Full Body Massage', price: 15000, price_is_variable: false, duration_minutes: 60, deposit_amount: 5000 },
    { name: 'Facial Treatment', price: 10000, price_is_variable: false, duration_minutes: 45, deposit_amount: 3000 },
  ],
  salon: [
    { name: 'Haircut & Styling', price: 5000, price_is_variable: false, duration_minutes: 45, deposit_amount: 0 },
    { name: 'Braiding', price: 10000, price_is_variable: false, duration_minutes: 120, deposit_amount: 3000 },
    { name: 'Manicure & Pedicure', price: 5000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 },
  ],
  gym: [
    { name: 'Personal Training', price: 10000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 },
    { name: 'Group Class', price: 3000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 },
  ],
  clinic: [
    { name: 'Consultation', price: 10000, price_is_variable: false, duration_minutes: 30, deposit_amount: 5000 },
    { name: 'Check-up', price: 20000, price_is_variable: false, duration_minutes: 60, deposit_amount: 10000 },
  ],
  consultant: [{ name: 'Consultation Session', price: 25000, price_is_variable: false, duration_minutes: 60, deposit_amount: 10000 }],
  event_services: [
    { name: 'Standard Package', price: 50000, price_is_variable: false, duration_minutes: 180, deposit_amount: 15000 },
    { name: 'Premium Package', price: 100000, price_is_variable: false, duration_minutes: 300, deposit_amount: 30000 },
  ],
  car_park: [{ name: 'Hourly Parking', price: 500, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 }],
  tattoo: [
    { name: 'Small Tattoo', price: 15000, price_is_variable: false, duration_minutes: 60, deposit_amount: 5000 },
    { name: 'Medium Tattoo', price: 35000, price_is_variable: false, duration_minutes: 120, deposit_amount: 10000 },
    { name: 'Consultation', price: 0, price_is_variable: false, duration_minutes: 30, deposit_amount: 0 },
  ],
  real_estate: [
    { name: 'Property Viewing', price: 0, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 },
    { name: 'Consultation', price: 10000, price_is_variable: false, duration_minutes: 45, deposit_amount: 0 },
  ],
  travel_agency: [{ name: 'Travel Consultation', price: 5000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 }],
  veterinary: [
    { name: 'Consultation', price: 10000, price_is_variable: false, duration_minutes: 30, deposit_amount: 3000 },
    { name: 'Vaccination', price: 8000, price_is_variable: false, duration_minutes: 15, deposit_amount: 0 },
    { name: 'Grooming', price: 5000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 },
  ],
  dental: [
    { name: 'Check-up', price: 10000, price_is_variable: false, duration_minutes: 30, deposit_amount: 5000 },
    { name: 'Cleaning', price: 15000, price_is_variable: false, duration_minutes: 45, deposit_amount: 5000 },
    { name: 'Filling', price: 25000, price_is_variable: false, duration_minutes: 60, deposit_amount: 10000 },
  ],
  coworking: [
    { name: 'Hot Desk (Day)', price: 3000, price_is_variable: false, duration_minutes: 480, deposit_amount: 0 },
    { name: 'Private Office (Day)', price: 10000, price_is_variable: false, duration_minutes: 480, deposit_amount: 0 },
    { name: 'Meeting Room (Hour)', price: 5000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 },
  ],
  tutor: [
    { name: 'Private Lesson', price: 10000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 },
    { name: 'Group Session', price: 5000, price_is_variable: false, duration_minutes: 90, deposit_amount: 0 },
  ],
  photographer: [
    { name: 'Portrait Session', price: 30000, price_is_variable: false, duration_minutes: 60, deposit_amount: 10000 },
    { name: 'Event Coverage', price: 100000, price_is_variable: false, duration_minutes: 240, deposit_amount: 30000 },
  ],
  car_wash: [
    { name: 'Basic Wash', price: 2000, price_is_variable: false, duration_minutes: 30, deposit_amount: 0 },
    { name: 'Full Wash & Polish', price: 5000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 },
    { name: 'Interior Detail', price: 8000, price_is_variable: false, duration_minutes: 90, deposit_amount: 0 },
  ],
  nail_tech: [
    { name: 'Gel Nails', price: 5000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 },
    { name: 'Pedicure', price: 3000, price_is_variable: false, duration_minutes: 45, deposit_amount: 0 },
  ],
  mua: [
    { name: 'Bridal Makeup', price: 50000, price_is_variable: false, duration_minutes: 120, deposit_amount: 15000 },
    { name: 'Glam Makeup', price: 20000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 },
  ],
  pet_grooming: [
    { name: 'Full Groom', price: 10000, price_is_variable: false, duration_minutes: 90, deposit_amount: 0 },
    { name: 'Bath & Brush', price: 5000, price_is_variable: false, duration_minutes: 45, deposit_amount: 0 },
  ],
  therapy: [
    { name: 'Individual Session', price: 25000, price_is_variable: false, duration_minutes: 50, deposit_amount: 0 },
    { name: 'Couples Session', price: 40000, price_is_variable: false, duration_minutes: 90, deposit_amount: 0 },
  ],
  mechanic: [
    { name: 'General Service', price: 15000, price_is_variable: false, duration_minutes: 120, deposit_amount: 0 },
    { name: 'Diagnostics', price: 5000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 },
  ],
  cleaning: [
    { name: 'Home Deep Clean', price: 20000, price_is_variable: false, duration_minutes: 180, deposit_amount: 5000 },
    { name: 'Office Cleaning', price: 30000, price_is_variable: false, duration_minutes: 240, deposit_amount: 10000 },
  ],
  plumber: [
    { name: 'Repair / Fix', price: 0, price_is_variable: true, duration_minutes: 60, deposit_amount: 0 },
    { name: 'Installation', price: 0, price_is_variable: true, duration_minutes: 120, deposit_amount: 0 },
  ],
  pest_control: [{ name: 'Fumigation', price: 25000, price_is_variable: false, duration_minutes: 120, deposit_amount: 10000 }],
  driving_school: [
    { name: 'Beginner Lesson', price: 5000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 },
    { name: 'Test Preparation', price: 8000, price_is_variable: false, duration_minutes: 90, deposit_amount: 0 },
  ],
  music_studio: [
    { name: 'Private Lesson', price: 10000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 },
    { name: 'Studio Rehearsal', price: 5000, price_is_variable: false, duration_minutes: 120, deposit_amount: 0 },
  ],
  legal: [
    { name: 'Legal Consultation', price: 25000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 },
    { name: 'Notarization', price: 10000, price_is_variable: false, duration_minutes: 30, deposit_amount: 0 },
  ],
  accounting: [{ name: 'Tax Consultation', price: 15000, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 }],
  security: [{ name: 'CCTV Installation', price: 0, price_is_variable: true, duration_minutes: 180, deposit_amount: 0 }],
  other: [{ name: 'General Booking', price: 0, price_is_variable: false, duration_minutes: 60, deposit_amount: 0 }],
};

// ── Default Services per Category (on-demand, no calendar needed) ──
export const DEFAULT_SERVICES: Record<BusinessCategoryKey, Array<{
  name: string;
  price: number;
  price_is_variable: boolean;
  duration_minutes: number | null;
  deposit_amount: number;
}>> = {
  restaurant: [],
  barber: [],
  spa: [],
  salon: [],
  gym: [],
  clinic: [],
  consultant: [],
  church: [
    { name: 'Tithe', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
    { name: 'Offering', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
    { name: 'Building Fund', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
    { name: 'Welfare', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
  ],
  mosque: [
    { name: 'Zakat', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
    { name: 'Sadaqah', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
    { name: 'Fitrah', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
  ],
  school: [
    { name: 'School Fees', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
    { name: 'PTA Dues', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
    { name: 'Exam Fees', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
  ],
  ngo: [
    { name: 'Donation', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
    { name: 'Membership', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
  ],
  shop: [],
  food_delivery: [],
  events: [],
  event_services: [],
  transport: [],
  cinema: [],
  car_park: [
    { name: 'Daily Parking', price: 3000, price_is_variable: false, duration_minutes: null, deposit_amount: 0 },
    { name: 'Monthly Pass', price: 30000, price_is_variable: false, duration_minutes: null, deposit_amount: 0 },
  ],
  tattoo: [],
  real_estate: [],
  travel_agency: [],
  logistics: [],
  taxi: [{ name: 'Ride Payment', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 }],
  government: [
    { name: 'Utility Bill', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
    { name: 'Application Fee', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
  ],
  crowdfunding_org: [],
  instagram_vendor: [], // legacy — merged into 'shop'
  mall_vendor: [], // legacy — merged into 'shop'
  laundry: [
    { name: 'Wash & Fold', price: 3000, price_is_variable: false, duration_minutes: null, deposit_amount: 0 },
    { name: 'Dry Cleaning', price: 5000, price_is_variable: false, duration_minutes: null, deposit_amount: 0 },
    { name: 'Ironing Only', price: 1500, price_is_variable: false, duration_minutes: null, deposit_amount: 0 },
  ],
  veterinary: [],
  dental: [],
  coworking: [],
  tutor: [],
  photographer: [],
  pharmacy: [],
  hotel: [],
  car_wash: [],
  catering: [],
  funeral: [
    { name: 'Service Fee', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
    { name: 'Memorial Contribution', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 },
  ],
  tailor: [],
  shortlet: [],
  nail_tech: [],
  mua: [],
  pet_grooming: [],
  therapy: [],
  bakery: [
    { name: 'Custom Cake', price: 15000, price_is_variable: true, duration_minutes: null, deposit_amount: 5000 },
    { name: 'Pastries Box', price: 5000, price_is_variable: false, duration_minutes: null, deposit_amount: 0 },
  ],
  mechanic: [],
  cleaning: [],
  plumber: [],
  pest_control: [],
  driving_school: [],
  music_studio: [],
  legal: [],
  daycare: [
    { name: 'Monthly Fee', price: 50000, price_is_variable: false, duration_minutes: null, deposit_amount: 0 },
    { name: 'After-School Care', price: 20000, price_is_variable: false, duration_minutes: null, deposit_amount: 0 },
  ],
  printing: [
    { name: 'Business Cards', price: 5000, price_is_variable: false, duration_minutes: null, deposit_amount: 0 },
    { name: 'Banner / Signage', price: 15000, price_is_variable: true, duration_minutes: null, deposit_amount: 5000 },
  ],
  car_rental: [],
  supermarket: [],
  security: [{ name: 'Event Security', price: 0, price_is_variable: true, duration_minutes: null, deposit_amount: 0 }],
  accounting: [{ name: 'Bookkeeping (monthly)', price: 30000, price_is_variable: false, duration_minutes: null, deposit_amount: 0 }],
  // ── New categories ──
  cafe: [],
  bar: [],
  lounge: [],
  food_truck: [],
  yoga: [],
  pilates: [],
  dance: [],
  martial_arts: [],
  bootcamp: [],
  courier: [],
  moving: [],
  bus: [],
  language_school: [],
  training_academy: [],
  dog_walking: [],
  pet_boarding: [],
  pet_training: [],
  videographer: [],
  dj: [],
  graphic_designer: [],
  content_creator: [],
  property_manager: [],
  mortgage_broker: [],
  handyman: [],
  hvac: [],
  landscaping: [],
  electrician: [],
  medspa: [],
  lash_tech: [],
  waxing: [],
  optician: [],
  physiotherapy: [],
  other: [],
};

// ── Default Properties (for reservation categories) ──
export const DEFAULT_PROPERTIES: Partial<Record<BusinessCategoryKey, Array<{
  name: string;
  price: number;
  deposit_amount: number;
  property_type: string;
  max_guests: number;
  bedrooms: number;
  bathrooms: number;
}>>> = {
  shortlet: [
    { name: 'Studio Apartment', price: 25000, deposit_amount: 10000, property_type: 'studio', max_guests: 2, bedrooms: 0, bathrooms: 1 },
    { name: '1-Bedroom Apartment', price: 45000, deposit_amount: 15000, property_type: 'apartment', max_guests: 3, bedrooms: 1, bathrooms: 1 },
    { name: '2-Bedroom Apartment', price: 75000, deposit_amount: 25000, property_type: 'apartment', max_guests: 5, bedrooms: 2, bathrooms: 2 },
  ],
  hotel: [
    { name: 'Standard Room', price: 25000, deposit_amount: 10000, property_type: 'room', max_guests: 2, bedrooms: 1, bathrooms: 1 },
    { name: 'Deluxe Room', price: 45000, deposit_amount: 15000, property_type: 'room', max_guests: 2, bedrooms: 1, bathrooms: 1 },
    { name: 'Suite', price: 80000, deposit_amount: 25000, property_type: 'suite', max_guests: 4, bedrooms: 2, bathrooms: 2 },
  ],
  car_rental: [
    { name: 'Sedan', price: 25000, deposit_amount: 10000, property_type: 'vehicle', max_guests: 4, bedrooms: 0, bathrooms: 0 },
    { name: 'SUV', price: 40000, deposit_amount: 15000, property_type: 'vehicle', max_guests: 6, bedrooms: 0, bathrooms: 0 },
    { name: 'Van / Bus', price: 60000, deposit_amount: 20000, property_type: 'vehicle', max_guests: 12, bedrooms: 0, bathrooms: 0 },
  ],
};

// ── Cities & Neighborhoods (backward-compat alias for NG) ──
export const CITIES = COUNTRIES.NG.cities;

// ── Booking Defaults ──
export const BOOKING_DEFAULTS = {
  maxPartySize: 20,
  maxAdvanceDays: 30,
  reminderHours: [24, 2],
} as const;

/** Category-specific max party/quantity size */
export function getMaxQuantity(category: BusinessCategoryKey): number {
  switch (category) {
    case 'barber':
    case 'salon':
    case 'tattoo':
    case 'photographer':
      return 5;
    case 'clinic':
    case 'dental':
    case 'veterinary':
    case 'consultant':
      return 3;
    case 'spa':
    case 'tutor':
      return 6;
    case 'gym':
    case 'coworking':
      return 10;
    case 'hotel':
    case 'shortlet':
      return 10;
    case 'restaurant':
    case 'catering':
      return 20;
    case 'events':
    case 'cinema':
    case 'transport':
      return 50;
    default:
      return BOOKING_DEFAULTS.maxPartySize;
  }
}

// ── Time Slots ──
export function generateTimeSlots(
  openTime: string = '12:00',
  closeTime: string = '22:00',
  intervalMinutes: number = 30,
): string[] {
  const slots: string[] = [];
  const [openH, openM] = openTime.split(':').map(Number);
  const [closeH, closeM] = closeTime.split(':').map(Number);
  let current = openH * 60 + openM;
  let end = closeH * 60 + closeM;

  // Handle midnight-crossing hours (e.g., 22:00-06:00 means close is next day)
  // If equal, return empty (not 24hrs)
  if (end === current) return slots;
  if (end < current) {
    end += 24 * 60; // treat close time as next day
  }

  while (current < end) {
    // Wrap hours past midnight back to 0-23 range
    const wrapped = current % (24 * 60);
    const h = Math.floor(wrapped / 60);
    const m = wrapped % 60;
    slots.push(`${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}`);
    current += intervalMinutes;
  }
  return slots;
}

// ── Staff Schedule Day Keys ──
// Canonical short keys matching dashboard storage: sun, mon, tue, wed, thu, fri, sat
// Also supports legacy long-form keys: sunday, monday, etc.
const SHORT_DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const LONG_DAY_KEYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;

/** Convert a JS Date.getDay() index (0=Sun) to the canonical short day key used by the dashboard. */
export function getDayKeyShort(dayIndex: number): string {
  return SHORT_DAY_KEYS[dayIndex] || 'sun';
}

/** Look up a staff schedule entry, supporting both short (mon) and long (monday) stored keys. */
export function getStaffDaySchedule(
  schedule: Record<string, { start?: string; end?: string }> | null | undefined,
  dayIndex: number,
): { start?: string; end?: string } | undefined {
  if (!schedule || Object.keys(schedule).length === 0) return undefined;
  return schedule[SHORT_DAY_KEYS[dayIndex]] || schedule[LONG_DAY_KEYS[dayIndex]] || undefined;
}

/** Check if a staff member is available for a given day index and time range. */
export function isStaffAvailable(
  schedule: Record<string, { start?: string; end?: string }> | null | undefined,
  dayIndex: number,
  bookingTime: string,
  durationMinutes: number,
): boolean {
  // NULL or empty schedule = unrestricted
  if (!schedule || Object.keys(schedule).length === 0) return true;

  const daySchedule = getStaffDaySchedule(schedule, dayIndex);
  // Configured schedule but no entry for this day = unavailable
  if (!daySchedule || !daySchedule.start) return false;

  const [bH, bM] = bookingTime.split(':').map(Number);
  const bookingStart = bH * 60 + bM;
  const bookingEnd = bookingStart + durationMinutes;

  const [sH, sM] = daySchedule.start.split(':').map(Number);
  const staffStart = sH * 60 + sM;

  const endTime = daySchedule.end || '23:59';
  const [eH, eM] = endTime.split(':').map(Number);
  const staffEnd = eH * 60 + eM;

  // Booking start must be >= staff start, booking end must be <= staff end
  return bookingStart >= staffStart && bookingEnd <= staffEnd;
}

// ── Slug Generator ──
export function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .trim();
}

// ── Format Naira ──
export function formatNaira(amount: number): string {
  return new Intl.NumberFormat('en-NG', {
    style: 'currency',
    currency: 'NGN',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(amount);
}

// ── Bot Code Generator ──
export function generateBotCode(name: string): string {
  const stopWords = new Set(['the', 'and', 'restaurant', 'kitchen', 'bar', 'lounge', 'cafe', 'eatery', 'by']);
  return name
    .toUpperCase()
    .replace(/&/g, '')
    .replace(/[^A-Z0-9\s-]/g, '')
    .split(/\s+/)
    .filter(w => w.length > 0 && !stopWords.has(w.toLowerCase()))
    .join('-')
    .replace(/-+/g, '-')
    .slice(0, 30);
}

// ── Platform Fee Calculator ──
/** @deprecated Use `getPlatformFees()` from `@/lib/getPlatformFees` instead — it reads fees from the database. */
export function calculatePlatformFee(
  amount: number,
  tier: SubscriptionTier,
  // Kept for call-site compatibility; the trial never waives the fee (Owner 2026-11-08).
  _isInTrial: boolean,
): { feePercentage: number; feeFlat: number; feeTotal: number } {
  const tierConfig = PRICING_TIERS[tier];
  const percentageFee = Math.round(amount * tierConfig.feePercentage / 100);
  const feeTotal = percentageFee + tierConfig.feeFlat;
  return {
    feePercentage: tierConfig.feePercentage,
    feeFlat: tierConfig.feeFlat,
    feeTotal,
  };
}

// ── DB-backed Country Helpers ──
// Registration pattern to avoid circular deps — lib/countries.ts calls registerCountryResolver() after import.

type CountryResolverFn = (code: string) => {
  name: string; flag: string; dialing_code: string; currency_code: string;
  currency_symbol: string; currency_locale: string; payment_gateway: string;
  phone_digits: number; phone_pattern: string; phone_placeholder: string;
  cities: Record<string, { name: string; neighborhoods: string[] }>;
  pricing?: Record<string, { price: number; feeFlat: number }>;
  verification_tiers?: Record<string, { label: string; limit: number; requirements: string }>;
  doc_types?: { key: string; label: string; desc: string }[];
} | null;

let _countryResolver: CountryResolverFn | null = null;

/** Called by lib/countries.ts to register its getCountry function */
export function registerCountryResolver(fn: CountryResolverFn): void {
  _countryResolver = fn;
}

/** Get CountryRow from DB cache, or null if not loaded */
function _getCountryFromDb(code: string) {
  return _countryResolver?.(code) ?? null;
}

/** Strict: DB-backed country config only. Returns null if not in DB cache.
 *  Use for authoritative paths (payment routing, currency, dialing code). */
function _getCountryConfigStrict(code: string): CountryConfig | null {
  const db = _getCountryFromDb(code);
  if (!db) return null;
  return {
    name: db.name,
    flag: db.flag,
    dialingCode: db.dialing_code,
    currencyCode: db.currency_code,
    currencySymbol: db.currency_symbol,
    currencyLocale: db.currency_locale,
    paymentGateway: db.payment_gateway as PaymentGatewayName,
    phoneDigits: db.phone_digits,
    phonePattern: db.phone_pattern ? new RegExp(db.phone_pattern) : /./,
    phonePlaceholder: db.phone_placeholder,
    cities: db.cities,
  };
}

/** Display: DB cache first, hardcoded fallback for rendering resilience.
 *  NEVER use for authoritative financial/routing decisions. */
function _getCountryConfigDisplay(code: string): CountryConfig {
  return _getCountryConfigStrict(code) ?? COUNTRIES[code as keyof typeof COUNTRIES] ?? COUNTRIES.NG;
}

// ── Multi-Country Helpers ──

/** Get phone placeholder — display-only, fallback OK */
export function getPhonePlaceholder(countryCode: CountryCode = 'NG'): string {
  const config = _getCountryConfigDisplay(countryCode);
  return `${config.dialingCode} ${config.phonePlaceholder}`;
}

/** Get dialing code — AUTHORITATIVE, fail-closed. DB cache must be loaded. */
export function getDialingCode(countryCode: CountryCode = 'NG'): string {
  const c = _getCountryConfigStrict(countryCode);
  if (!c) throw new Error(`[AUTHORITATIVE] Country ${countryCode} not resolved from DB — ensure loadCountries() completed`);
  return c.dialingCode;
}

/** Get currency symbol — display-only, fallback OK */
export function getCurrencySymbol(countryCode: CountryCode = 'NG'): string {
  return _getCountryConfigDisplay(countryCode).currencySymbol;
}

/** Get currency code (e.g. 'NGN', 'USD') — AUTHORITATIVE, fail-closed. DB cache must be loaded. */
export function getCurrencyCode(countryCode: CountryCode = 'NG'): string {
  const c = _getCountryConfigStrict(countryCode);
  if (!c) throw new Error(`[AUTHORITATIVE] Country ${countryCode} not resolved from DB — ensure loadCountries() completed`);
  return c.currencyCode;
}

/** Format currency — display-only, fallback OK */
export function formatCurrency(amount: number, countryCode: CountryCode = 'NG'): string {
  const c = _getCountryConfigDisplay(countryCode);
  // Show whole numbers by default; only show decimals if amount has cents
  const hasCents = amount % 1 !== 0;
  return new Intl.NumberFormat(c.currencyLocale, {
    style: 'currency',
    currency: c.currencyCode,
    minimumFractionDigits: hasCents ? 2 : 0,
    maximumFractionDigits: hasCents ? 2 : 0,
  }).format(amount);
}

/**
 * Format an amount using an authoritative ISO 4217 currency code.
 * No country→currency map — uses the code directly with Intl.NumberFormat.
 * If the code is unknown/unsupported by the runtime, returns "CODE amount" safely.
 * Never silently falls back to NGN.
 */
export function formatCurrencyCode(amount: number, currencyCode: string, locale?: string): string {
  const code = (currencyCode || '').toUpperCase().trim();
  if (!code || code.length < 3) return `${code || '???'} ${amount.toLocaleString('en-US', { minimumFractionDigits: amount % 1 !== 0 ? 2 : 0, maximumFractionDigits: 2 })}`;
  try {
    const hasCents = amount % 1 !== 0;
    return new Intl.NumberFormat(locale || 'en-US', {
      style: 'currency',
      currency: code,
      minimumFractionDigits: hasCents ? 2 : 0,
      maximumFractionDigits: hasCents ? 2 : 0,
    }).format(amount);
  } catch {
    // Intl doesn't recognize this currency code — safe literal fallback
    return `${code} ${amount.toLocaleString('en-US', { minimumFractionDigits: amount % 1 !== 0 ? 2 : 0, maximumFractionDigits: 2 })}`;
  }
}

/**
 * Merchant-facing words for a live Waaiio fee (price display fix, 2026-12-29). Pass the fee read from the
 * live settings, never a constant. 0% with no flat part reads "No Waaiio transaction fee"; any other fee
 * keeps the existing "N% Waaiio fee per transaction" wording.
 */
export function waaiioFeeWords(feePercentage: number, feeFlatText?: string | null): string {
  if (feePercentage === 0 && !feeFlatText) return 'No Waaiio transaction fee';
  return `${feePercentage}%${feeFlatText ? ` + ${feeFlatText}` : ''} Waaiio fee per transaction`;
}

/** Plan names, limits and feature lists for a country. Prices here are display fallbacks: merchant-facing
 * price and fee text reads the live settings instead (/api/public/pricing). Fee lines are not included. */
export function getPricingTiers(countryCode: CountryCode = 'NG'): Record<SubscriptionTier, {
  name: string;
  price: number;
  feePercentage: number;
  feeFlat: number;
  maxBookings: number;
  whitelabel: boolean;
  features: string[];
}> {
  // Display-only pricing: DB cache first, per-code display fallback (no NG default)
  const dbCountry = _getCountryFromDb(countryCode);
  const cp = dbCountry?.pricing && Object.keys(dbCountry.pricing).length > 0
    ? dbCountry.pricing as Record<string, { price: number; feeFlat: number }>
    : COUNTRY_PRICING[countryCode as keyof typeof COUNTRY_PRICING] ?? { free: { price: 0, feeFlat: 0 }, growth: { price: 0, feeFlat: 0 }, business: { price: 0, feeFlat: 0 } };
  const fmt = (amt: number) => formatCurrency(amt, countryCode);

  return {
    free: {
      ...PRICING_TIERS.free,
      price: 0,
      feeFlat: cp.free.feeFlat,
      features: [...TIER_FEATURES.free.highlights],
    },
    growth: {
      ...PRICING_TIERS.growth,
      price: cp.growth.price,
      feeFlat: cp.growth.feeFlat,
      features: [...TIER_FEATURES.growth.highlights],
    },
    business: {
      ...PRICING_TIERS.business,
      price: cp.business.price,
      feeFlat: cp.business.feeFlat,
      features: [...TIER_FEATURES.business.highlights],
    },
  };
}

/** Get locale — display-only, fallback OK */
export function getLocale(countryCode: CountryCode = 'NG'): string {
  return _getCountryConfigDisplay(countryCode).currencyLocale;
}

// ── Distance Unit Configuration ──

/** Countries where miles are the conventional distance unit for road/delivery distances */
const IMPERIAL_DISTANCE_COUNTRIES: ReadonlySet<string> = new Set(['US', 'GB']);

const KM_PER_MILE = 1.609344;
const MILE_PER_KM = 1 / KM_PER_MILE;

/** Returns 'mi' for US/UK, 'km' for all other countries */
export function getDistanceUnit(countryCode: string): 'mi' | 'km' {
  return IMPERIAL_DISTANCE_COUNTRIES.has(countryCode) ? 'mi' : 'km';
}

/** Convert kilometers to miles */
export function kmToMiles(km: number): number {
  return Math.round(km * MILE_PER_KM * 10) / 10;
}

/** Convert miles to kilometers */
export function milesToKm(miles: number): number {
  return Math.round(miles * KM_PER_MILE * 10) / 10;
}

/** Convert a canonical km value to the display unit for a given country */
export function kmToDisplayUnit(km: number, countryCode: string): number {
  return getDistanceUnit(countryCode) === 'mi' ? kmToMiles(km) : km;
}

/** Convert a display-unit value back to canonical km */
export function displayUnitToKm(value: number, countryCode: string): number {
  return getDistanceUnit(countryCode) === 'mi' ? milesToKm(value) : value;
}

/** Format a distance with the appropriate unit label */
export function formatDistance(km: number, countryCode: string): string {
  const unit = getDistanceUnit(countryCode);
  const display = unit === 'mi' ? kmToMiles(km) : km;
  return `${display.toFixed(1)} ${unit}`;
}

/** Get cities — display-only, fallback OK */
export function getCitiesForCountry(countryCode: CountryCode = 'NG') {
  const dbCountry = _getCountryFromDb(countryCode);
  if (dbCountry?.cities && Object.keys(dbCountry.cities).length > 0) return dbCountry.cities;
  return _getCountryConfigDisplay(countryCode).cities;
}

/** Get payment gateway — AUTHORITATIVE, fail-closed. DB cache must be loaded. */
export function getPaymentGatewayForCountry(countryCode: CountryCode = 'NG'): PaymentGatewayName {
  const c = _getCountryConfigStrict(countryCode);
  if (!c) throw new Error(`[AUTHORITATIVE] Country ${countryCode} not resolved from DB — ensure loadCountries() completed`);
  return c.paymentGateway;
}

// ── Verification / KYC Configuration ──

export type VerificationLevel = 'unverified' | 'basic' | 'standard' | 'full';

interface VerificationTier {
  label: string;
  limit: number; // monthly payout limit in local currency; 999999999 = unlimited
  requirements: string;
}

const VERIFICATION_TIERS: Record<CountryCode, Record<VerificationLevel, VerificationTier>> = {
  NG: {
    unverified: { label: 'Unverified', limit: 0, requirements: 'Just signed up' },
    basic: { label: 'Basic', limit: 500_000, requirements: 'Email + Phone + Bank verified' },
    standard: { label: 'Standard', limit: 5_000_000, requirements: '+ Business document (CAC/license)' },
    full: { label: 'Full', limit: 999_999_999, requirements: '+ Government ID + Address proof' },
  },
  US: {
    unverified: { label: 'Unverified', limit: 0, requirements: 'Just signed up' },
    basic: { label: 'Basic', limit: 5_000, requirements: 'Email + Phone + Bank verified' },
    standard: { label: 'Standard', limit: 50_000, requirements: '+ Business document (EIN/license)' },
    full: { label: 'Full', limit: 999_999_999, requirements: '+ Government ID + Address proof' },
  },
  GB: {
    unverified: { label: 'Unverified', limit: 0, requirements: 'Just signed up' },
    basic: { label: 'Basic', limit: 4_000, requirements: 'Email + Phone + Bank verified' },
    standard: { label: 'Standard', limit: 40_000, requirements: '+ Business document (Companies House/license)' },
    full: { label: 'Full', limit: 999_999_999, requirements: '+ Government ID + Address proof' },
  },
  CA: {
    unverified: { label: 'Unverified', limit: 0, requirements: 'Just signed up' },
    basic: { label: 'Basic', limit: 7_000, requirements: 'Email + Phone + Bank verified' },
    standard: { label: 'Standard', limit: 70_000, requirements: '+ Business document (BN/license)' },
    full: { label: 'Full', limit: 999_999_999, requirements: '+ Government ID + Address proof' },
  },
  GH: {
    unverified: { label: 'Unverified', limit: 0, requirements: 'Just signed up' },
    basic: { label: 'Basic', limit: 50_000, requirements: 'Email + Phone + Bank verified' },
    standard: { label: 'Standard', limit: 500_000, requirements: '+ Business document (RGD certificate/license)' },
    full: { label: 'Full', limit: 999_999_999, requirements: '+ Government ID + Address proof' },
  },
};

export function getVerificationTiers(countryCode: CountryCode = 'NG') {
  const dbCountry = _getCountryFromDb(countryCode);
  if (dbCountry?.verification_tiers && Object.keys(dbCountry.verification_tiers).length > 0) {
    return dbCountry.verification_tiers as Record<VerificationLevel, VerificationTier>;
  }
  return VERIFICATION_TIERS[countryCode as keyof typeof VERIFICATION_TIERS] ?? VERIFICATION_TIERS.NG;
}

export function getPayoutLimit(countryCode: CountryCode = 'NG', level: VerificationLevel = 'unverified'): number {
  const tiers = getVerificationTiers(countryCode);
  return tiers[level]?.limit ?? 0;
}

export function formatPayoutLimit(countryCode: CountryCode = 'NG', level: VerificationLevel = 'unverified'): string {
  const limit = getPayoutLimit(countryCode, level);
  if (limit === 0) return 'No payouts';
  if (limit >= 999_999_999) return 'Unlimited';
  return formatCurrency(limit, countryCode);
}

// Per-country document types for KYC verification
export interface DocTypeConfig {
  key: string;
  label: string;
  desc: string;
}

const COUNTRY_DOC_TYPES: Record<CountryCode, DocTypeConfig[]> = {
  NG: [
    { key: 'cac_certificate', label: 'CAC Certificate', desc: 'Certificate of incorporation from CAC' },
    { key: 'business_license', label: 'Business License', desc: 'State or local business license' },
    { key: 'government_id', label: 'Government ID', desc: 'National ID, voter\'s card, or driver\'s license' },
    { key: 'utility_bill', label: 'Utility Bill', desc: 'Recent utility bill showing business address' },
    { key: 'tin_certificate', label: 'TIN Certificate', desc: 'Tax Identification Number certificate' },
  ],
  US: [
    { key: 'ein_letter', label: 'EIN Letter', desc: 'IRS EIN confirmation letter (CP 575)' },
    { key: 'business_license', label: 'Business License', desc: 'State or local business license' },
    { key: 'government_id', label: 'Government ID', desc: 'Driver\'s license, passport, or state ID' },
    { key: 'utility_bill', label: 'Utility Bill', desc: 'Recent utility bill showing business address' },
    { key: 'articles_of_incorporation', label: 'Articles of Incorporation', desc: 'State-filed articles of incorporation' },
  ],
  GB: [
    { key: 'companies_house', label: 'Companies House Certificate', desc: 'Certificate of incorporation from Companies House' },
    { key: 'business_license', label: 'Business License', desc: 'Local authority business license' },
    { key: 'government_id', label: 'Government ID', desc: 'Passport or UK driving licence' },
    { key: 'utility_bill', label: 'Utility Bill', desc: 'Recent utility bill showing business address' },
    { key: 'hmrc_registration', label: 'HMRC Registration', desc: 'HMRC tax registration document' },
  ],
  CA: [
    { key: 'bn_certificate', label: 'Business Number Certificate', desc: 'CRA Business Number registration' },
    { key: 'business_license', label: 'Business License', desc: 'Provincial or municipal business license' },
    { key: 'government_id', label: 'Government ID', desc: 'Driver\'s licence, passport, or provincial ID' },
    { key: 'utility_bill', label: 'Utility Bill', desc: 'Recent utility bill showing business address' },
    { key: 'articles_of_incorporation', label: 'Articles of Incorporation', desc: 'Federal or provincial incorporation docs' },
  ],
  GH: [
    { key: 'rgd_certificate', label: 'RGD Certificate', desc: 'Registrar General\'s Department certificate' },
    { key: 'business_license', label: 'Business License', desc: 'District assembly business license' },
    { key: 'government_id', label: 'Government ID', desc: 'Ghana Card, passport, or voter\'s ID' },
    { key: 'utility_bill', label: 'Utility Bill', desc: 'Recent utility bill showing business address' },
    { key: 'tin_certificate', label: 'TIN Certificate', desc: 'GRA Tax Identification Number certificate' },
  ],
};

export function getDocTypesForCountry(countryCode: CountryCode = 'NG'): DocTypeConfig[] {
  const dbCountry = _getCountryFromDb(countryCode);
  if (dbCountry?.doc_types && dbCountry.doc_types.length > 0) return dbCountry.doc_types;
  return COUNTRY_DOC_TYPES[countryCode as keyof typeof COUNTRY_DOC_TYPES] ?? COUNTRY_DOC_TYPES.NG;
}

export function getDocTypeLabel(countryCode: CountryCode, key: string): string {
  const docs = getDocTypesForCountry(countryCode);
  const dt = docs.find(d => d.key === key);
  return dt?.label || key.replace(/_/g, ' ');
}
