export interface ScenarioPhrase {
  id: string;
  ja: string;
  gloss: {
    en: string;
    es: string;
  };
  situation: string;
  reviewed: boolean;
}

export const SCENARIO_PHRASES: Readonly<Record<string, readonly ScenarioPhrase[]>> = {
  "free-practice": [
    {
      id: "free-practice-01",
      ja: "すみません、もう一度お願いします。",
      gloss: {
        en: "Excuse me, could you say that again?",
        es: "Disculpe, ¿puede repetirlo, por favor?",
      },
      situation: "ask the other person to repeat what they said",
      reviewed: false,
    },
    {
      id: "free-practice-02",
      ja: "もう少しゆっくり話していただけますか。",
      gloss: {
        en: "Could you speak a little more slowly?",
        es: "¿Podría hablar un poco más despacio?",
      },
      situation: "ask the other person to slow down",
      reviewed: false,
    },
    {
      id: "free-practice-03",
      ja: "それはどういう意味ですか。",
      gloss: {
        en: "What does that mean?",
        es: "¿Qué significa eso?",
      },
      situation: "ask about an unfamiliar word or phrase",
      reviewed: false,
    },
    {
      id: "free-practice-04",
      ja: "ちょっと待ってください。",
      gloss: {
        en: "Please wait a moment.",
        es: "Espere un momento, por favor.",
      },
      situation: "buy a second to think before replying",
      reviewed: false,
    },
    {
      id: "free-practice-05",
      ja: "これは日本語で何と言いますか。",
      gloss: {
        en: "How do you say that in Japanese?",
        es: "¿Cómo se dice esto en japonés?",
      },
      situation: "ask how to express something in Japanese",
      reviewed: false,
    },
    {
      id: "free-practice-06",
      ja: "はい、わかりました。",
      gloss: {
        en: "Yes, I understand.",
        es: "Sí, entiendo.",
      },
      situation: "confirm that you understood",
      reviewed: false,
    },
    {
      id: "free-practice-07",
      ja: "すみません、よくわかりませんでした。",
      gloss: {
        en: "Sorry, I did not quite understand.",
        es: "Perdón, no entendí bien.",
      },
      situation: "let your partner know you did not understand",
      reviewed: false,
    },
    {
      id: "free-practice-08",
      ja: "ほかの話をしませんか。",
      gloss: {
        en: "Shall we talk about something else?",
        es: "¿Hablamos de otra cosa?",
      },
      situation: "suggest switching to a new topic",
      reviewed: false,
    },
  ],
  intro: [
    {
      id: "intro-01",
      ja: "はじめまして。よろしくお願いします。",
      gloss: {
        en: "Nice to meet you. I look forward to getting to know you.",
        es: "Mucho gusto. Espero que nos llevemos bien.",
      },
      situation: "greet someone for the first time",
      reviewed: false,
    },
    {
      id: "intro-02",
      ja: "お名前は何ですか。",
      gloss: {
        en: "What is your name?",
        es: "¿Cómo te llamas?",
      },
      situation: "ask for the other person's name",
      reviewed: false,
    },
    {
      id: "intro-03",
      ja: "どちらのご出身ですか。",
      gloss: {
        en: "Where are you from?",
        es: "¿De dónde eres?",
      },
      situation: "ask where the other person is from",
      reviewed: false,
    },
    {
      id: "intro-04",
      ja: "今、日本語を勉強しています。",
      gloss: {
        en: "I am studying Japanese right now.",
        es: "Ahora estoy estudiando japonés.",
      },
      situation: "mention that you are learning Japanese",
      reviewed: false,
    },
    {
      id: "intro-05",
      ja: "お仕事は何をしていますか。",
      gloss: {
        en: "What do you do for work?",
        es: "¿A qué te dedicas?",
      },
      situation: "ask about the other person's job",
      reviewed: false,
    },
    {
      id: "intro-06",
      ja: "趣味は映画を見ることです。",
      gloss: {
        en: "My hobby is watching movies.",
        es: "Mi pasatiempo es ver películas.",
      },
      situation: "share a simple hobby",
      reviewed: false,
    },
    {
      id: "intro-07",
      ja: "休みの日はよく散歩します。",
      gloss: {
        en: "On my days off, I often go for a walk.",
        es: "En mis días libres suelo salir a caminar.",
      },
      situation: "say what you do on your days off",
      reviewed: false,
    },
    {
      id: "intro-08",
      ja: "お会いできてうれしいです。",
      gloss: {
        en: "I am happy to meet you.",
        es: "Me alegra conocerte.",
      },
      situation: "express that you are glad to meet them",
      reviewed: false,
    },
  ],
  convenience: [
    {
      id: "convenience-01",
      ja: "すみません、お水はどこにありますか。",
      gloss: {
        en: "Excuse me, where is the water?",
        es: "Disculpe, ¿dónde está el agua?",
      },
      situation: "ask where an item is in the store",
      reviewed: false,
    },
    {
      id: "convenience-02",
      ja: "これをください。",
      gloss: {
        en: "I will take this, please.",
        es: "Me llevo esto, por favor.",
      },
      situation: "buy an item at the register",
      reviewed: false,
    },
    {
      id: "convenience-03",
      ja: "はい、温めてください。",
      gloss: {
        en: "Yes, please heat it up.",
        es: "Sí, caliéntelo, por favor.",
      },
      situation: "accept the clerk's offer to microwave a bento",
      reviewed: false,
    },
    {
      id: "convenience-04",
      ja: "いいえ、そのままで大丈夫です。",
      gloss: {
        en: "No, it is fine as it is.",
        es: "No, así está bien.",
      },
      situation: "decline having your food heated up",
      reviewed: false,
    },
    {
      id: "convenience-05",
      ja: "袋は大丈夫です。",
      gloss: {
        en: "I do not need a bag.",
        es: "No necesito bolsa.",
      },
      situation: "decline a shopping bag",
      reviewed: false,
    },
    {
      id: "convenience-06",
      ja: "袋を一つお願いします。",
      gloss: {
        en: "One bag, please.",
        es: "Una bolsa, por favor.",
      },
      situation: "ask for one shopping bag",
      reviewed: false,
    },
    {
      id: "convenience-07",
      ja: "お箸をいただけますか。",
      gloss: {
        en: "Could I have chopsticks?",
        es: "¿Me podría dar palillos?",
      },
      situation: "request disposable chopsticks",
      reviewed: false,
    },
    {
      id: "convenience-08",
      ja: "カードで払えますか。",
      gloss: {
        en: "Can I pay by card?",
        es: "¿Puedo pagar con tarjeta?",
      },
      situation: "ask if card payment is accepted",
      reviewed: false,
    },
  ],
  restaurant: [
    {
      id: "restaurant-01",
      ja: "一人です。空いていますか。",
      gloss: {
        en: "Just one person. Do you have a seat?",
        es: "Es para una persona. ¿Hay mesa disponible?",
      },
      situation: "ask for a table when entering",
      reviewed: false,
    },
    {
      id: "restaurant-02",
      ja: "メニューを見せてください。",
      gloss: {
        en: "Please show me the menu.",
        es: "Muéstreme el menú, por favor.",
      },
      situation: "ask to look at the menu",
      reviewed: false,
    },
    {
      id: "restaurant-03",
      ja: "おすすめは何ですか。",
      gloss: {
        en: "What do you recommend?",
        es: "¿Qué me recomienda?",
      },
      situation: "ask for a dish recommendation",
      reviewed: false,
    },
    {
      id: "restaurant-04",
      ja: "お水をください。",
      gloss: {
        en: "Water, please.",
        es: "Agua, por favor.",
      },
      situation: "ask for water",
      reviewed: false,
    },
    {
      id: "restaurant-05",
      ja: "これを一つお願いします。",
      gloss: {
        en: "One of these, please.",
        es: "Uno de estos, por favor.",
      },
      situation: "order a food item",
      reviewed: false,
    },
    {
      id: "restaurant-06",
      ja: "あまり辛くないものはありますか。",
      gloss: {
        en: "Do you have something that is not too spicy?",
        es: "¿Tienen algo que no sea muy picante?",
      },
      situation: "ask for a mild dish",
      reviewed: false,
    },
    {
      id: "restaurant-07",
      ja: "とてもおいしかったです。",
      gloss: {
        en: "It was very delicious.",
        es: "Estuvo muy delicioso.",
      },
      situation: "compliment the meal",
      reviewed: false,
    },
    {
      id: "restaurant-08",
      ja: "お会計をお願いします。",
      gloss: {
        en: "The bill, please.",
        es: "La cuenta, por favor.",
      },
      situation: "ask to pay the bill",
      reviewed: false,
    },
  ],
  weather: [
    {
      id: "weather-01",
      ja: "今日はいい天気ですね。",
      gloss: {
        en: "The weather is nice today, isn't it?",
        es: "Hace buen tiempo hoy, ¿verdad?",
      },
      situation: "start small talk on a pleasant day",
      reviewed: false,
    },
    {
      id: "weather-02",
      ja: "今日はちょっと寒いですね。",
      gloss: {
        en: "It is a little cold today, isn't it?",
        es: "Hace un poco de frío hoy, ¿verdad?",
      },
      situation: "comment on chilly weather",
      reviewed: false,
    },
    {
      id: "weather-03",
      ja: "今日はとても暑いですね。",
      gloss: {
        en: "It is very hot today, isn't it?",
        es: "Hace mucho calor hoy, ¿verdad?",
      },
      situation: "comment on hot weather",
      reviewed: false,
    },
    {
      id: "weather-04",
      ja: "雨が降りそうですね。",
      gloss: {
        en: "It looks like it is going to rain.",
        es: "Parece que va a llover.",
      },
      situation: "remark on cloudy skies and possible rain",
      reviewed: false,
    },
    {
      id: "weather-05",
      ja: "傘を持ってきました。",
      gloss: {
        en: "I brought an umbrella.",
        es: "Traje un paraguas.",
      },
      situation: "mention that you prepared for rain",
      reviewed: false,
    },
    {
      id: "weather-06",
      ja: "明日は晴れると思いますか。",
      gloss: {
        en: "Do you think it will be sunny tomorrow?",
        es: "¿Cree que mañana estará soleado?",
      },
      situation: "ask about tomorrow's forecast",
      reviewed: false,
    },
    {
      id: "weather-07",
      ja: "春が一番好きです。",
      gloss: {
        en: "I like spring the best.",
        es: "La primavera es mi estación favorita.",
      },
      situation: "talk about your favorite season",
      reviewed: false,
    },
    {
      id: "weather-08",
      ja: "暖かい日に公園へ行きたいです。",
      gloss: {
        en: "I want to go to the park on a warm day.",
        es: "Quiero ir al parque en un día cálido.",
      },
      situation: "share an outdoor plan for nice weather",
      reviewed: false,
    },
  ],
  hobbies: [
    {
      id: "hobbies-01",
      ja: "趣味は何ですか。",
      gloss: {
        en: "What are your hobbies?",
        es: "¿Cuáles son tus pasatiempos?",
      },
      situation: "ask about the other person's interests",
      reviewed: false,
    },
    {
      id: "hobbies-02",
      ja: "私の趣味は写真を撮ることです。",
      gloss: {
        en: "My hobby is taking photos.",
        es: "Mi pasatiempo es tomar fotos.",
      },
      situation: "introduce your own hobby",
      reviewed: false,
    },
    {
      id: "hobbies-03",
      ja: "休みの日はよく映画を見ます。",
      gloss: {
        en: "I often watch movies on my days off.",
        es: "Suelo ver películas en mis días libres.",
      },
      situation: "describe how you spend free time",
      reviewed: false,
    },
    {
      id: "hobbies-04",
      ja: "料理を作るのが好きです。",
      gloss: {
        en: "I like cooking.",
        es: "Me gusta cocinar.",
      },
      situation: "talk about an activity you enjoy",
      reviewed: false,
    },
    {
      id: "hobbies-05",
      ja: "どのくらい続けていますか。",
      gloss: {
        en: "How long have you been doing it?",
        es: "¿Cuánto tiempo llevas haciéndolo?",
      },
      situation: "ask how long someone has practiced a hobby",
      reviewed: false,
    },
    {
      id: "hobbies-06",
      ja: "私もそれが好きです。",
      gloss: {
        en: "I like that too.",
        es: "A mí también me gusta eso.",
      },
      situation: "show a shared interest",
      reviewed: false,
    },
    {
      id: "hobbies-07",
      ja: "おすすめの本や映画はありますか。",
      gloss: {
        en: "Do you have any recommended books or movies?",
        es: "¿Tienes algún libro o película recomendada?",
      },
      situation: "ask for a recommendation in their hobby",
      reviewed: false,
    },
    {
      id: "hobbies-08",
      ja: "今度一緒に行きませんか。",
      gloss: {
        en: "Would you like to go together sometime?",
        es: "¿Te gustaría ir juntos alguna vez?",
      },
      situation: "suggest doing an activity together later",
      reviewed: false,
    },
  ],
  directions: [
    {
      id: "directions-01",
      ja: "すみません、ちょっとお聞きしてもいいですか。",
      gloss: {
        en: "Excuse me, may I ask you something?",
        es: "Disculpe, ¿puedo preguntarle algo?",
      },
      situation: "politely get a passerby's attention",
      reviewed: false,
    },
    {
      id: "directions-02",
      ja: "駅はどこですか。",
      gloss: {
        en: "Where is the station?",
        es: "¿Dónde está la estación?",
      },
      situation: "ask for the location of a destination",
      reviewed: false,
    },
    {
      id: "directions-03",
      ja: "ここへはどう行けばいいですか。",
      gloss: {
        en: "How do I get to this place?",
        es: "¿Cómo puedo llegar a este lugar?",
      },
      situation: "ask for directions while pointing to a place",
      reviewed: false,
    },
    {
      id: "directions-04",
      ja: "歩いてどのくらいかかりますか。",
      gloss: {
        en: "How long does it take on foot?",
        es: "¿Cuánto tiempo toma caminando?",
      },
      situation: "ask about walking time",
      reviewed: false,
    },
    {
      id: "directions-05",
      ja: "まっすぐ行けばいいですか。",
      gloss: {
        en: "Should I just go straight?",
        es: "¿Solo tengo que seguir recto?",
      },
      situation: "confirm walking straight ahead",
      reviewed: false,
    },
    {
      id: "directions-06",
      ja: "次の角を右に曲がればいいですか。",
      gloss: {
        en: "Should I turn right at the next corner?",
        es: "¿Debo doblar a la derecha en la próxima esquina?",
      },
      situation: "confirm where to turn",
      reviewed: false,
    },
    {
      id: "directions-07",
      ja: "ここから近いですか。",
      gloss: {
        en: "Is it close to here?",
        es: "¿Está cerca de aquí?",
      },
      situation: "check if the destination is nearby",
      reviewed: false,
    },
    {
      id: "directions-08",
      ja: "わかりました。ありがとうございます。",
      gloss: {
        en: "I understand. Thank you very much.",
        es: "Entendido. Muchas gracias.",
      },
      situation: "confirm directions and thank the person",
      reviewed: false,
    },
  ],
  doctor: [
    {
      id: "doctor-01",
      ja: "昨日から具合が悪いです。",
      gloss: {
        en: "I have been feeling unwell since yesterday.",
        es: "Me siento mal desde ayer.",
      },
      situation: "explain when your symptoms started",
      reviewed: false,
    },
    {
      id: "doctor-02",
      ja: "頭が痛くて、少し熱があります。",
      gloss: {
        en: "I have a headache and a slight fever.",
        es: "Me duele la cabeza y tengo un poco de fiebre.",
      },
      situation: "describe a headache and fever",
      reviewed: false,
    },
    {
      id: "doctor-03",
      ja: "のどが痛いです。",
      gloss: {
        en: "My throat hurts.",
        es: "Me duele la garganta.",
      },
      situation: "report a sore throat",
      reviewed: false,
    },
    {
      id: "doctor-04",
      ja: "せきが出ます。",
      gloss: {
        en: "I have a cough.",
        es: "Tengo tos.",
      },
      situation: "report coughing",
      reviewed: false,
    },
    {
      id: "doctor-05",
      ja: "薬のアレルギーはありません。",
      gloss: {
        en: "I have no medicine allergies.",
        es: "No tengo alergias a medicamentos.",
      },
      situation: "answer about allergies",
      reviewed: false,
    },
    {
      id: "doctor-06",
      ja: "この薬はいつ飲めばいいですか。",
      gloss: {
        en: "When should I take this medicine?",
        es: "¿Cuándo debo tomar esta medicina?",
      },
      situation: "ask about medicine timing",
      reviewed: false,
    },
    {
      id: "doctor-07",
      ja: "一日に何回飲めばいいですか。",
      gloss: {
        en: "How many times a day should I take it?",
        es: "¿Cuántas veces al día debo tomarla?",
      },
      situation: "ask about daily dosage frequency",
      reviewed: false,
    },
    {
      id: "doctor-08",
      ja: "よくわかりました。ありがとうございます。",
      gloss: {
        en: "I understand clearly. Thank you.",
        es: "Entendí bien. Muchas gracias.",
      },
      situation: "acknowledge the doctor's instructions",
      reviewed: false,
    },
  ],
  shopping: [
    {
      id: "shopping-01",
      ja: "ちょっと見ているだけです。",
      gloss: {
        en: "I am just looking.",
        es: "Solo estoy mirando.",
      },
      situation: "tell a clerk you are browsing",
      reviewed: false,
    },
    {
      id: "shopping-02",
      ja: "これはいくらですか。",
      gloss: {
        en: "How much is this?",
        es: "¿Cuánto cuesta esto?",
      },
      situation: "ask for an item's price",
      reviewed: false,
    },
    {
      id: "shopping-03",
      ja: "もう少し大きいサイズはありますか。",
      gloss: {
        en: "Do you have a slightly larger size?",
        es: "¿Tiene una talla un poco más grande?",
      },
      situation: "ask for a bigger size",
      reviewed: false,
    },
    {
      id: "shopping-04",
      ja: "ほかの色はありますか。",
      gloss: {
        en: "Do you have other colors?",
        es: "¿Tiene otros colores?",
      },
      situation: "ask about color options",
      reviewed: false,
    },
    {
      id: "shopping-05",
      ja: "着てみてもいいですか。",
      gloss: {
        en: "May I try this on?",
        es: "¿Puedo probármelo?",
      },
      situation: "ask to try on clothing",
      reviewed: false,
    },
    {
      id: "shopping-06",
      ja: "少し小さいみたいです。",
      gloss: {
        en: "It seems a little small.",
        es: "Parece un poco pequeño.",
      },
      situation: "comment on the fit after trying it on",
      reviewed: false,
    },
    {
      id: "shopping-07",
      ja: "これを買います。",
      gloss: {
        en: "I will buy this one.",
        es: "Compraré este.",
      },
      situation: "tell the clerk you want to purchase an item",
      reviewed: false,
    },
    {
      id: "shopping-08",
      ja: "クレジットカードは使えますか。",
      gloss: {
        en: "Can I use a credit card?",
        es: "¿Puedo usar tarjeta de crédito?",
      },
      situation: "ask if credit cards are accepted",
      reviewed: false,
    },
  ],
  hotel: [
    {
      id: "hotel-01",
      ja: "チェックインをお願いします。",
      gloss: {
        en: "I would like to check in, please.",
        es: "Quiero hacer el check-in, por favor.",
      },
      situation: "start the check-in process at the front desk",
      reviewed: false,
    },
    {
      id: "hotel-02",
      ja: "今日から二泊で予約しています。",
      gloss: {
        en: "I have a reservation for two nights starting today.",
        es: "Tengo una reserva por dos noches desde hoy.",
      },
      situation: "give your reservation length",
      reviewed: false,
    },
    {
      id: "hotel-03",
      ja: "朝ごはんは何時からですか。",
      gloss: {
        en: "What time does breakfast start?",
        es: "¿A qué hora empieza el desayuno?",
      },
      situation: "ask about breakfast hours",
      reviewed: false,
    },
    {
      id: "hotel-04",
      ja: "チェックアウトは何時ですか。",
      gloss: {
        en: "What time is check-out?",
        es: "¿A qué hora es el check-out?",
      },
      situation: "ask about check-out time",
      reviewed: false,
    },
    {
      id: "hotel-05",
      ja: "ワイファイのパスワードを教えてください。",
      gloss: {
        en: "Please tell me the Wi-Fi password.",
        es: "¿Me puede dar la contraseña del Wi-Fi?",
      },
      situation: "ask for the internet password",
      reviewed: false,
    },
    {
      id: "hotel-06",
      ja: "タオルをもう一枚いただけますか。",
      gloss: {
        en: "Could I have one more towel?",
        es: "¿Me podría dar una toalla más?",
      },
      situation: "request an extra towel",
      reviewed: false,
    },
    {
      id: "hotel-07",
      ja: "荷物を預かってもらえますか。",
      gloss: {
        en: "Could you hold my luggage?",
        es: "¿Podrían guardar mi equipaje?",
      },
      situation: "ask the front desk to store luggage",
      reviewed: false,
    },
    {
      id: "hotel-08",
      ja: "エレベーターはどこですか。",
      gloss: {
        en: "Where is the elevator?",
        es: "¿Dónde está el ascensor?",
      },
      situation: "ask for the way to the elevator",
      reviewed: false,
    },
  ],
  phone: [
    {
      id: "phone-01",
      ja: "もしもし、予約をお願いしたいのですが。",
      gloss: {
        en: "Hello, I would like to make a reservation.",
        es: "Hola, quisiera hacer una reservación.",
      },
      situation: "state the purpose of a reservation call",
      reviewed: false,
    },
    {
      id: "phone-02",
      ja: "明日の夜、予約できますか。",
      gloss: {
        en: "Can I make a reservation for tomorrow evening?",
        es: "¿Puedo reservar para mañana por la noche?",
      },
      situation: "check availability for tomorrow evening",
      reviewed: false,
    },
    {
      id: "phone-03",
      ja: "二人でお願いします。",
      gloss: {
        en: "For two people, please.",
        es: "Para dos personas, por favor.",
      },
      situation: "give the number of guests",
      reviewed: false,
    },
    {
      id: "phone-04",
      ja: "七時にお願いできますか。",
      gloss: {
        en: "Could we book for seven o'clock?",
        es: "¿Podría ser a las siete?",
      },
      situation: "request a specific time",
      reviewed: false,
    },
    {
      id: "phone-05",
      ja: "すみません、少し聞こえにくいです。",
      gloss: {
        en: "Sorry, it is a bit hard to hear.",
        es: "Disculpe, cuesta un poco escuchar.",
      },
      situation: "say the call audio is unclear",
      reviewed: false,
    },
    {
      id: "phone-06",
      ja: "もう一度ゆっくりお願いします。",
      gloss: {
        en: "Once more slowly, please.",
        es: "Una vez más despacio, por favor.",
      },
      situation: "ask the staff to repeat slowly over the phone",
      reviewed: false,
    },
    {
      id: "phone-07",
      ja: "時間を確認してもいいですか。",
      gloss: {
        en: "May I confirm the time?",
        es: "¿Puedo confirmar la hora?",
      },
      situation: "double-check the booking time",
      reviewed: false,
    },
    {
      id: "phone-08",
      ja: "ありがとうございました。失礼します。",
      gloss: {
        en: "Thank you very much. Goodbye.",
        es: "Muchas gracias. Hasta luego.",
      },
      situation: "end the phone call politely",
      reviewed: false,
    },
  ],
  train: [
    {
      id: "train-01",
      ja: "すみません、東京駅へ行く電車はどれですか。",
      gloss: {
        en: "Excuse me, which train goes to Tokyo Station?",
        es: "Disculpe, ¿qué tren va a la estación de Tokio?",
      },
      situation: "ask which train to take",
      reviewed: false,
    },
    {
      id: "train-02",
      ja: "何番線から出ますか。",
      gloss: {
        en: "Which platform does it leave from?",
        es: "¿De qué andén sale?",
      },
      situation: "ask for the departure platform",
      reviewed: false,
    },
    {
      id: "train-03",
      ja: "切符を二枚買いたいです。",
      gloss: {
        en: "I want to buy two tickets.",
        es: "Quiero comprar dos boletos.",
      },
      situation: "buy train tickets",
      reviewed: false,
    },
    {
      id: "train-04",
      ja: "どこで乗り換えればいいですか。",
      gloss: {
        en: "Where should I transfer?",
        es: "¿Dónde debo hacer transbordo?",
      },
      situation: "ask for transfer information",
      reviewed: false,
    },
    {
      id: "train-05",
      ja: "次の電車は何時ですか。",
      gloss: {
        en: "What time is the next train?",
        es: "¿A qué hora es el próximo tren?",
      },
      situation: "ask for the next departure time",
      reviewed: false,
    },
    {
      id: "train-06",
      ja: "ここまでいくらですか。",
      gloss: {
        en: "How much is the fare to here?",
        es: "¿Cuánto cuesta hasta aquí?",
      },
      situation: "ask the ticket price to a station",
      reviewed: false,
    },
    {
      id: "train-07",
      ja: "カードにチャージできますか。",
      gloss: {
        en: "Can I add money to my card?",
        es: "¿Puedo recargar mi tarjeta?",
      },
      situation: "ask about topping up a transit card",
      reviewed: false,
    },
    {
      id: "train-08",
      ja: "どのくらいかかりますか。",
      gloss: {
        en: "How long does the ride take?",
        es: "¿Cuánto tiempo tarda el viaje?",
      },
      situation: "ask about travel time",
      reviewed: false,
    },
  ],
  "post-office": [
    {
      id: "post-office-01",
      ja: "この荷物を送りたいです。",
      gloss: {
        en: "I want to send this package.",
        es: "Quiero enviar este paquete.",
      },
      situation: "tell the clerk you want to mail a parcel",
      reviewed: false,
    },
    {
      id: "post-office-02",
      ja: "海外へ送れますか。",
      gloss: {
        en: "Can I send it overseas?",
        es: "¿Puedo enviarlo al extranjero?",
      },
      situation: "ask about international shipping",
      reviewed: false,
    },
    {
      id: "post-office-03",
      ja: "送料はいくらですか。",
      gloss: {
        en: "How much is the shipping fee?",
        es: "¿Cuánto cuesta el envío?",
      },
      situation: "ask for the postage cost",
      reviewed: false,
    },
    {
      id: "post-office-04",
      ja: "届くまで何日かかりますか。",
      gloss: {
        en: "How many days will it take to arrive?",
        es: "¿Cuántos días tarda en llegar?",
      },
      situation: "ask about delivery time",
      reviewed: false,
    },
    {
      id: "post-office-05",
      ja: "一番安い方法はどれですか。",
      gloss: {
        en: "Which is the cheapest method?",
        es: "¿Cuál es el método más barato?",
      },
      situation: "ask for the lowest-cost shipping option",
      reviewed: false,
    },
    {
      id: "post-office-06",
      ja: "切手を三枚ください。",
      gloss: {
        en: "Three stamps, please.",
        es: "Tres estampillas, por favor.",
      },
      situation: "buy postage stamps",
      reviewed: false,
    },
    {
      id: "post-office-07",
      ja: "ここに住所を書けばいいですか。",
      gloss: {
        en: "Should I write the address here?",
        es: "¿Debo escribir la dirección aquí?",
      },
      situation: "ask for help filling out the shipping form",
      reviewed: false,
    },
    {
      id: "post-office-08",
      ja: "箱も買えますか。",
      gloss: {
        en: "Can I also buy a box?",
        es: "¿También puedo comprar una caja?",
      },
      situation: "ask to purchase a shipping box",
      reviewed: false,
    },
  ],
};
