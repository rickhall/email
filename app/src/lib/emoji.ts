// The composer's emoji picker: a hand-picked set of common emoji, in categories, each with the
// words it's found by. They're text, drawn by the system's own emoji font, so they look as on
// any other app there. (English search words for now, as most pickers have.)

export type EmojiCategory = 'smileys' | 'people' | 'nature' | 'food' | 'activities' | 'travel' | 'objects' | 'symbols';

export interface Emoji {
  /** the emoji itself */
  e: string;
  /** what it's found by, space-separated: its name first */
  w: string;
}

/** Each category's emoji, in the order shown, with the one on its tab. */
export const EMOJI: { id: EmojiCategory; icon: string; list: Emoji[] }[] = [
  {
    id: 'smileys',
    icon: '😀',
    list: [
      { e: '😀', w: 'grinning smile happy' },
      { e: '😃', w: 'smiley happy joy' },
      { e: '😄', w: 'smile happy joy laugh' },
      { e: '😁', w: 'grin beaming happy' },
      { e: '😆', w: 'laughing satisfied haha' },
      { e: '😅', w: 'sweat smile relief phew' },
      { e: '🤣', w: 'rofl rolling floor laughing lol' },
      { e: '😂', w: 'joy tears laughing lol' },
      { e: '🙂', w: 'slight smile' },
      { e: '🙃', w: 'upside down silly' },
      { e: '😉', w: 'wink' },
      { e: '😊', w: 'blush smiling happy' },
      { e: '😇', w: 'innocent halo angel' },
      { e: '🥰', w: 'smiling hearts love adore' },
      { e: '😍', w: 'heart eyes love' },
      { e: '🤩', w: 'star struck excited wow' },
      { e: '😘', w: 'kiss blowing love' },
      { e: '😋', w: 'yum delicious tasty' },
      { e: '😛', w: 'tongue playful' },
      { e: '😜', w: 'winking tongue crazy' },
      { e: '🤪', w: 'zany crazy goofy' },
      { e: '🤑', w: 'money mouth rich' },
      { e: '🤗', w: 'hug hugging' },
      { e: '🤭', w: 'hand over mouth oops giggle' },
      { e: '🤫', w: 'shush quiet secret' },
      { e: '🤔', w: 'thinking hmm' },
      { e: '🤐', w: 'zipper mouth secret' },
      { e: '🤨', w: 'raised eyebrow skeptical' },
      { e: '😐', w: 'neutral meh' },
      { e: '😑', w: 'expressionless blank' },
      { e: '😶', w: 'no mouth speechless' },
      { e: '😏', w: 'smirk' },
      { e: '😒', w: 'unamused meh' },
      { e: '🙄', w: 'eye roll rolling eyes whatever' },
      { e: '😬', w: 'grimace awkward eek' },
      { e: '😌', w: 'relieved calm' },
      { e: '😔', w: 'pensive sad' },
      { e: '😪', w: 'sleepy tired' },
      { e: '😴', w: 'sleeping zzz tired' },
      { e: '😷', w: 'mask sick ill' },
      { e: '🤒', w: 'thermometer sick fever' },
      { e: '🤢', w: 'nauseated sick gross' },
      { e: '🤧', w: 'sneezing cold sick' },
      { e: '🥵', w: 'hot heat sweating' },
      { e: '🥶', w: 'cold freezing' },
      { e: '🥴', w: 'woozy dizzy drunk' },
      { e: '😵', w: 'dizzy knocked out' },
      { e: '🤯', w: 'exploding head mind blown wow' },
      { e: '🥳', w: 'party celebrate birthday' },
      { e: '😎', w: 'cool sunglasses' },
      { e: '🤓', w: 'nerd geek' },
      { e: '🧐', w: 'monocle curious inspect' },
      { e: '😕', w: 'confused' },
      { e: '😟', w: 'worried' },
      { e: '🙁', w: 'slight frown sad' },
      { e: '😮', w: 'open mouth surprised wow' },
      { e: '😲', w: 'astonished shocked' },
      { e: '😳', w: 'flushed embarrassed' },
      { e: '🥺', w: 'pleading puppy eyes please' },
      { e: '😢', w: 'cry sad tear' },
      { e: '😭', w: 'sob crying sad' },
      { e: '😱', w: 'scream fear shocked' },
      { e: '😖', w: 'confounded frustrated' },
      { e: '😩', w: 'weary tired' },
      { e: '😫', w: 'tired exhausted' },
      { e: '🥱', w: 'yawn bored tired' },
      { e: '😤', w: 'triumph huff' },
      { e: '😡', w: 'rage angry mad' },
      { e: '😠', w: 'angry mad' },
      { e: '🤬', w: 'cursing swearing angry' },
      { e: '😈', w: 'smiling devil' },
      { e: '💀', w: 'skull dead' },
      { e: '💩', w: 'poop' },
      { e: '🤡', w: 'clown' },
      { e: '👻', w: 'ghost boo' },
      { e: '👽', w: 'alien' },
      { e: '🤖', w: 'robot bot' },
      { e: '😺', w: 'smiling cat' },
      { e: '🙈', w: 'see no evil monkey' },
      { e: '🙉', w: 'hear no evil monkey' },
      { e: '🙊', w: 'speak no evil monkey' },
      { e: '❤️', w: 'red heart love' },
      { e: '🧡', w: 'orange heart' },
      { e: '💛', w: 'yellow heart' },
      { e: '💚', w: 'green heart' },
      { e: '💙', w: 'blue heart' },
      { e: '💜', w: 'purple heart' },
      { e: '🖤', w: 'black heart' },
      { e: '🤍', w: 'white heart' },
      { e: '💔', w: 'broken heart' },
      { e: '💕', w: 'two hearts love' },
      { e: '💯', w: 'hundred 100 perfect' },
      { e: '💥', w: 'boom collision' },
      { e: '💫', w: 'dizzy star' },
      { e: '💬', w: 'speech bubble chat' },
      { e: '💤', w: 'zzz sleep' },
    ],
  },
  {
    id: 'people',
    icon: '👋',
    list: [
      { e: '👋', w: 'wave hello hi bye' },
      { e: '🤚', w: 'raised back of hand' },
      { e: '✋', w: 'raised hand stop high five' },
      { e: '🖖', w: 'vulcan salute' },
      { e: '👌', w: 'ok okay perfect' },
      { e: '🤌', w: 'pinched fingers' },
      { e: '✌️', w: 'victory peace' },
      { e: '🤞', w: 'crossed fingers luck hope' },
      { e: '🤟', w: 'love you gesture' },
      { e: '🤘', w: 'rock on horns' },
      { e: '🤙', w: 'call me hang loose' },
      { e: '👈', w: 'point left' },
      { e: '👉', w: 'point right' },
      { e: '👆', w: 'point up' },
      { e: '👇', w: 'point down' },
      { e: '☝️', w: 'index pointing up' },
      { e: '👍', w: 'thumbs up yes like approve +1' },
      { e: '👎', w: 'thumbs down no dislike -1' },
      { e: '✊', w: 'raised fist' },
      { e: '👊', w: 'fist bump punch' },
      { e: '👏', w: 'clap applause bravo' },
      { e: '🙌', w: 'raising hands hooray celebrate' },
      { e: '👐', w: 'open hands' },
      { e: '🤲', w: 'palms up together' },
      { e: '🤝', w: 'handshake deal agreement' },
      { e: '🙏', w: 'pray please thanks thank you' },
      { e: '✍️', w: 'writing hand' },
      { e: '💪', w: 'muscle strong flex' },
      { e: '👀', w: 'eyes look see' },
      { e: '👁️', w: 'eye' },
      { e: '🧠', w: 'brain smart' },
      { e: '👶', w: 'baby' },
      { e: '🧒', w: 'child kid' },
      { e: '👦', w: 'boy' },
      { e: '👧', w: 'girl' },
      { e: '🧑', w: 'person adult' },
      { e: '👨', w: 'man' },
      { e: '👩', w: 'woman' },
      { e: '🧓', w: 'older person' },
      { e: '👴', w: 'old man grandpa' },
      { e: '👵', w: 'old woman grandma' },
      { e: '🙋', w: 'raising hand question' },
      { e: '🤷', w: 'shrug dunno whatever' },
      { e: '🤦', w: 'facepalm' },
      { e: '🙇', w: 'bow sorry' },
      { e: '💁', w: 'tipping hand information' },
      { e: '🧑‍💻', w: 'technologist developer coder laptop' },
      { e: '🧑‍🍳', w: 'cook chef' },
      { e: '🧑‍🏫', w: 'teacher' },
      { e: '🧑‍⚕️', w: 'health worker doctor nurse' },
      { e: '👮', w: 'police officer' },
      { e: '🕵️', w: 'detective' },
      { e: '🦸', w: 'superhero' },
      { e: '🧙', w: 'mage wizard' },
      { e: '🏃', w: 'running runner' },
      { e: '🚶', w: 'walking' },
      { e: '💃', w: 'dancing dancer' },
      { e: '🕺', w: 'man dancing' },
      { e: '👪', w: 'family' },
      { e: '💑', w: 'couple love' },
    ],
  },
  {
    id: 'nature',
    icon: '🐶',
    list: [
      { e: '🐶', w: 'dog puppy' },
      { e: '🐱', w: 'cat kitten' },
      { e: '🐭', w: 'mouse' },
      { e: '🐹', w: 'hamster' },
      { e: '🐰', w: 'rabbit bunny' },
      { e: '🦊', w: 'fox' },
      { e: '🐻', w: 'bear' },
      { e: '🐼', w: 'panda' },
      { e: '🐨', w: 'koala' },
      { e: '🐯', w: 'tiger' },
      { e: '🦁', w: 'lion' },
      { e: '🐮', w: 'cow' },
      { e: '🐷', w: 'pig' },
      { e: '🐸', w: 'frog' },
      { e: '🐵', w: 'monkey' },
      { e: '🐔', w: 'chicken' },
      { e: '🐧', w: 'penguin' },
      { e: '🐦', w: 'bird' },
      { e: '🦆', w: 'duck' },
      { e: '🦉', w: 'owl' },
      { e: '🐴', w: 'horse' },
      { e: '🦄', w: 'unicorn' },
      { e: '🐝', w: 'bee honeybee' },
      { e: '🐛', w: 'bug caterpillar' },
      { e: '🦋', w: 'butterfly' },
      { e: '🐌', w: 'snail slow' },
      { e: '🐢', w: 'turtle slow' },
      { e: '🐍', w: 'snake' },
      { e: '🐙', w: 'octopus' },
      { e: '🐟', w: 'fish' },
      { e: '🐬', w: 'dolphin' },
      { e: '🐳', w: 'whale' },
      { e: '🦈', w: 'shark' },
      { e: '🦘', w: 'kangaroo' },
      { e: '🐾', w: 'paw prints' },
      { e: '🌵', w: 'cactus' },
      { e: '🎄', w: 'christmas tree' },
      { e: '🌲', w: 'evergreen tree' },
      { e: '🌳', w: 'tree' },
      { e: '🌴', w: 'palm tree' },
      { e: '🌱', w: 'seedling plant grow' },
      { e: '🍀', w: 'four leaf clover luck' },
      { e: '🍁', w: 'maple leaf autumn fall' },
      { e: '🍂', w: 'fallen leaves autumn' },
      { e: '🌷', w: 'tulip flower' },
      { e: '🌹', w: 'rose flower' },
      { e: '🌻', w: 'sunflower' },
      { e: '🌸', w: 'cherry blossom flower' },
      { e: '💐', w: 'bouquet flowers' },
      { e: '🌞', w: 'sun face sunny' },
      { e: '☀️', w: 'sun sunny weather' },
      { e: '⛅', w: 'partly cloudy weather' },
      { e: '☁️', w: 'cloud cloudy weather' },
      { e: '🌧️', w: 'rain rainy weather' },
      { e: '⛈️', w: 'storm thunder weather' },
      { e: '❄️', w: 'snowflake snow cold' },
      { e: '⛄', w: 'snowman winter' },
      { e: '🌈', w: 'rainbow' },
      { e: '⚡', w: 'lightning zap high voltage' },
      { e: '🔥', w: 'fire hot lit flame' },
      { e: '💧', w: 'droplet water' },
      { e: '🌊', w: 'wave ocean sea' },
      { e: '🌙', w: 'moon night' },
      { e: '⭐', w: 'star' },
      { e: '🌟', w: 'glowing star' },
      { e: '🌍', w: 'earth globe world' },
    ],
  },
  {
    id: 'food',
    icon: '🍎',
    list: [
      { e: '🍎', w: 'apple red' },
      { e: '🍐', w: 'pear' },
      { e: '🍊', w: 'orange tangerine' },
      { e: '🍋', w: 'lemon' },
      { e: '🍌', w: 'banana' },
      { e: '🍉', w: 'watermelon' },
      { e: '🍇', w: 'grapes' },
      { e: '🍓', w: 'strawberry' },
      { e: '🍒', w: 'cherries' },
      { e: '🍑', w: 'peach' },
      { e: '🍍', w: 'pineapple' },
      { e: '🥝', w: 'kiwi' },
      { e: '🥑', w: 'avocado' },
      { e: '🍅', w: 'tomato' },
      { e: '🥕', w: 'carrot' },
      { e: '🌽', w: 'corn' },
      { e: '🥦', w: 'broccoli' },
      { e: '🥔', w: 'potato' },
      { e: '🍞', w: 'bread' },
      { e: '🥐', w: 'croissant' },
      { e: '🥨', w: 'pretzel' },
      { e: '🧀', w: 'cheese' },
      { e: '🥚', w: 'egg' },
      { e: '🍳', w: 'cooking fried egg breakfast' },
      { e: '🥓', w: 'bacon' },
      { e: '🥞', w: 'pancakes' },
      { e: '🍔', w: 'hamburger burger' },
      { e: '🍟', w: 'fries' },
      { e: '🍕', w: 'pizza' },
      { e: '🌭', w: 'hot dog' },
      { e: '🥪', w: 'sandwich' },
      { e: '🌮', w: 'taco' },
      { e: '🌯', w: 'burrito' },
      { e: '🥗', w: 'salad' },
      { e: '🍝', w: 'spaghetti pasta' },
      { e: '🍜', w: 'noodles ramen' },
      { e: '🍣', w: 'sushi' },
      { e: '🍱', w: 'bento' },
      { e: '🍦', w: 'ice cream' },
      { e: '🍩', w: 'doughnut donut' },
      { e: '🍪', w: 'cookie' },
      { e: '🎂', w: 'birthday cake' },
      { e: '🍰', w: 'cake shortcake' },
      { e: '🧁', w: 'cupcake' },
      { e: '🍫', w: 'chocolate' },
      { e: '🍬', w: 'candy' },
      { e: '🍿', w: 'popcorn' },
      { e: '☕', w: 'coffee hot beverage tea' },
      { e: '🍵', w: 'tea' },
      { e: '🥤', w: 'cup straw soda' },
      { e: '🍺', w: 'beer' },
      { e: '🍻', w: 'cheers beers' },
      { e: '🍷', w: 'wine' },
      { e: '🥂', w: 'champagne toast cheers' },
      { e: '🍸', w: 'cocktail' },
      { e: '🍽️', w: 'plate dinner' },
    ],
  },
  {
    id: 'activities',
    icon: '⚽',
    list: [
      { e: '⚽', w: 'soccer football' },
      { e: '🏀', w: 'basketball' },
      { e: '🏈', w: 'american football' },
      { e: '⚾', w: 'baseball' },
      { e: '🎾', w: 'tennis' },
      { e: '🏐', w: 'volleyball' },
      { e: '🏓', w: 'ping pong table tennis' },
      { e: '🏸', w: 'badminton' },
      { e: '⛳', w: 'golf' },
      { e: '🎣', w: 'fishing' },
      { e: '🏊', w: 'swimming' },
      { e: '🚴', w: 'cycling bike' },
      { e: '⛷️', w: 'skiing' },
      { e: '🏂', w: 'snowboard' },
      { e: '🏋️', w: 'weight lifting gym' },
      { e: '🧘', w: 'yoga meditation' },
      { e: '🏆', w: 'trophy winner' },
      { e: '🥇', w: 'gold medal first' },
      { e: '🥈', w: 'silver medal second' },
      { e: '🥉', w: 'bronze medal third' },
      { e: '🏅', w: 'medal' },
      { e: '🎉', w: 'party popper tada celebrate congratulations' },
      { e: '🎊', w: 'confetti celebrate' },
      { e: '🎈', w: 'balloon party' },
      { e: '🎁', w: 'gift present' },
      { e: '🎄', w: 'christmas tree' },
      { e: '🎃', w: 'jack o lantern halloween pumpkin' },
      { e: '🎆', w: 'fireworks' },
      { e: '🎮', w: 'video game controller' },
      { e: '🎲', w: 'dice game' },
      { e: '🧩', w: 'puzzle piece' },
      { e: '♟️', w: 'chess' },
      { e: '🎯', w: 'target bullseye direct hit' },
      { e: '🎨', w: 'art palette paint' },
      { e: '🎬', w: 'clapper movie film' },
      { e: '🎤', w: 'microphone karaoke sing' },
      { e: '🎧', w: 'headphones music' },
      { e: '🎵', w: 'music note' },
      { e: '🎸', w: 'guitar' },
      { e: '🎹', w: 'piano keyboard' },
      { e: '🥁', w: 'drum' },
    ],
  },
  {
    id: 'travel',
    icon: '✈️',
    list: [
      { e: '🚗', w: 'car automobile' },
      { e: '🚕', w: 'taxi' },
      { e: '🚌', w: 'bus' },
      { e: '🚑', w: 'ambulance' },
      { e: '🚒', w: 'fire engine' },
      { e: '🚚', w: 'truck delivery' },
      { e: '🚲', w: 'bicycle bike' },
      { e: '🛴', w: 'scooter' },
      { e: '🏍️', w: 'motorcycle' },
      { e: '🚂', w: 'train locomotive' },
      { e: '🚆', w: 'train' },
      { e: '🚇', w: 'metro subway' },
      { e: '✈️', w: 'airplane plane flight travel' },
      { e: '🛫', w: 'departure takeoff flight' },
      { e: '🛬', w: 'arrival landing flight' },
      { e: '🚀', w: 'rocket launch ship it' },
      { e: '🛸', w: 'ufo flying saucer' },
      { e: '🚁', w: 'helicopter' },
      { e: '⛵', w: 'sailboat' },
      { e: '🚢', w: 'ship' },
      { e: '⚓', w: 'anchor' },
      { e: '⛽', w: 'fuel gas station' },
      { e: '🚦', w: 'traffic light' },
      { e: '🚧', w: 'construction work in progress' },
      { e: '🗺️', w: 'map world' },
      { e: '🧭', w: 'compass' },
      { e: '🏔️', w: 'mountain snow' },
      { e: '🏕️', w: 'camping' },
      { e: '🏖️', w: 'beach umbrella holiday vacation' },
      { e: '🏝️', w: 'island' },
      { e: '🏠', w: 'house home' },
      { e: '🏡', w: 'house garden home' },
      { e: '🏢', w: 'office building' },
      { e: '🏥', w: 'hospital' },
      { e: '🏦', w: 'bank' },
      { e: '🏨', w: 'hotel' },
      { e: '🏫', w: 'school' },
      { e: '⛪', w: 'church' },
      { e: '🏰', w: 'castle' },
      { e: '🗽', w: 'statue of liberty' },
      { e: '🗼', w: 'tower' },
      { e: '🌉', w: 'bridge night' },
      { e: '🌃', w: 'night city' },
      { e: '🎡', w: 'ferris wheel' },
      { e: '🧳', w: 'luggage suitcase travel' },
    ],
  },
  {
    id: 'objects',
    icon: '💡',
    list: [
      { e: '⌚', w: 'watch time' },
      { e: '📱', w: 'phone mobile' },
      { e: '💻', w: 'laptop computer' },
      { e: '🖥️', w: 'desktop computer' },
      { e: '⌨️', w: 'keyboard' },
      { e: '🖱️', w: 'mouse computer' },
      { e: '🖨️', w: 'printer' },
      { e: '💾', w: 'floppy disk save' },
      { e: '📷', w: 'camera photo' },
      { e: '🎥', w: 'movie camera video' },
      { e: '📞', w: 'telephone receiver call' },
      { e: '📺', w: 'television tv' },
      { e: '🔋', w: 'battery' },
      { e: '🔌', w: 'plug electric' },
      { e: '💡', w: 'bulb idea light' },
      { e: '🔦', w: 'flashlight torch' },
      { e: '🕯️', w: 'candle' },
      { e: '💸', w: 'money flying spend' },
      { e: '💰', w: 'money bag' },
      { e: '💳', w: 'credit card' },
      { e: '💎', w: 'gem diamond' },
      { e: '🔧', w: 'wrench tool fix' },
      { e: '🔨', w: 'hammer tool' },
      { e: '🛠️', w: 'tools hammer wrench' },
      { e: '⚙️', w: 'gear settings cog' },
      { e: '🧰', w: 'toolbox' },
      { e: '🔑', w: 'key' },
      { e: '🔒', w: 'lock locked secure' },
      { e: '🔓', w: 'unlock unlocked' },
      { e: '🛡️', w: 'shield' },
      { e: '🧪', w: 'test tube experiment' },
      { e: '🔬', w: 'microscope' },
      { e: '🔭', w: 'telescope' },
      { e: '💊', w: 'pill medicine' },
      { e: '🩹', w: 'bandage' },
      { e: '🧹', w: 'broom clean' },
      { e: '🧻', w: 'toilet paper' },
      { e: '🛒', w: 'shopping cart' },
      { e: '✉️', w: 'envelope email letter mail' },
      { e: '📧', w: 'email e-mail' },
      { e: '📨', w: 'incoming envelope mail' },
      { e: '📩', w: 'envelope arrow mail' },
      { e: '📤', w: 'outbox sent' },
      { e: '📥', w: 'inbox' },
      { e: '📦', w: 'package box parcel' },
      { e: '📫', w: 'mailbox' },
      { e: '📝', w: 'memo note write' },
      { e: '📄', w: 'page document' },
      { e: '📎', w: 'paperclip attachment' },
      { e: '📌', w: 'pushpin pin' },
      { e: '📍', w: 'round pushpin location' },
      { e: '✂️', w: 'scissors cut' },
      { e: '🖊️', w: 'pen' },
      { e: '✏️', w: 'pencil' },
      { e: '📁', w: 'folder file' },
      { e: '📅', w: 'calendar date' },
      { e: '📆', w: 'calendar tear off' },
      { e: '🗓️', w: 'spiral calendar' },
      { e: '📊', w: 'bar chart stats' },
      { e: '📈', w: 'chart increasing up trend' },
      { e: '📉', w: 'chart decreasing down trend' },
      { e: '📋', w: 'clipboard' },
      { e: '📚', w: 'books library read' },
      { e: '📖', w: 'open book read' },
      { e: '🔖', w: 'bookmark' },
      { e: '🏷️', w: 'label tag' },
      { e: '🔍', w: 'magnifying glass search' },
      { e: '🔔', w: 'bell notification' },
      { e: '🔕', w: 'bell off mute silent' },
      { e: '📣', w: 'megaphone announcement' },
      { e: '⏰', w: 'alarm clock' },
      { e: '⏳', w: 'hourglass wait time' },
      { e: '🗑️', w: 'wastebasket trash delete bin' },
    ],
  },
  {
    id: 'symbols',
    icon: '✅',
    list: [
      { e: '✅', w: 'check mark done yes' },
      { e: '✔️', w: 'check mark tick' },
      { e: '☑️', w: 'check box ballot' },
      { e: '❌', w: 'cross mark no wrong' },
      { e: '❎', w: 'cross mark button' },
      { e: '➕', w: 'plus add' },
      { e: '➖', w: 'minus' },
      { e: '❓', w: 'question mark' },
      { e: '❗', w: 'exclamation mark important' },
      { e: '‼️', w: 'double exclamation' },
      { e: '⚠️', w: 'warning caution' },
      { e: '🚫', w: 'prohibited no forbidden' },
      { e: '⛔', w: 'no entry stop' },
      { e: '🛑', w: 'stop sign' },
      { e: '♻️', w: 'recycle' },
      { e: '✨', w: 'sparkles new shiny' },
      { e: '🆕', w: 'new button' },
      { e: '🆗', w: 'ok button' },
      { e: '🆒', w: 'cool button' },
      { e: '🆓', w: 'free button' },
      { e: '🔴', w: 'red circle' },
      { e: '🟠', w: 'orange circle' },
      { e: '🟡', w: 'yellow circle' },
      { e: '🟢', w: 'green circle' },
      { e: '🔵', w: 'blue circle' },
      { e: '🟣', w: 'purple circle' },
      { e: '⚫', w: 'black circle' },
      { e: '⚪', w: 'white circle' },
      { e: '⬆️', w: 'up arrow' },
      { e: '⬇️', w: 'down arrow' },
      { e: '⬅️', w: 'left arrow' },
      { e: '➡️', w: 'right arrow' },
      { e: '↩️', w: 'reply arrow return' },
      { e: '🔄', w: 'arrows repeat refresh sync' },
      { e: '🔁', w: 'repeat' },
      { e: '▶️', w: 'play' },
      { e: '⏸️', w: 'pause' },
      { e: '⏹️', w: 'stop' },
      { e: '🔇', w: 'mute muted' },
      { e: '🔊', w: 'speaker loud volume' },
      { e: '💲', w: 'dollar money' },
      { e: '©️', w: 'copyright' },
      { e: '®️', w: 'registered' },
      { e: '™️', w: 'trade mark' },
      { e: '#️⃣', w: 'hash number' },
      { e: '🔢', w: 'numbers 1234' },
      { e: '🅰️', w: 'a button' },
      { e: '🆘', w: 'sos help' },
      { e: '💤', w: 'zzz sleep' },
      { e: '🏁', w: 'chequered flag finish' },
      { e: '🚩', w: 'red flag' },
      { e: '🏳️', w: 'white flag surrender' },
      { e: '🏳️‍🌈', w: 'rainbow flag pride' },
    ],
  },
];

/** Every emoji once, for searching (one in two categories counts once). */
const ALL: Emoji[] = (() => {
  const seen = new Set<string>();
  return EMOJI.flatMap((c) => c.list).filter((x) => !seen.has(x.e) && seen.add(x.e));
})();

/** The emoji whose words start with each word of `query` ("thumbs", "red he"), the best first:
 *  those whose name starts with it, then the rest. Empty for an empty query. */
export function searchEmoji(query: string): Emoji[] {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const has = (x: Emoji) => {
    const own = x.w.split(' ');
    return words.every((q) => own.some((w) => w.startsWith(q)));
  };
  const found = ALL.filter(has);
  const first = words[0]!;
  return [...found.filter((x) => x.w.startsWith(first)), ...found.filter((x) => !x.w.startsWith(first))];
}

const RECENT_KEY = 'composer.recentEmoji';
const RECENT_MAX = 24;

/** The emoji picked lately on this computer, the latest first. */
export function recentEmoji(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

/** `e` picked: first among the recent ones. */
export function rememberEmoji(e: string): void {
  const next = [e, ...recentEmoji().filter((x) => x !== e)].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    /* storage full or off: not remembered */
  }
}

// ---- by name, as it's typed (`:wink`, `:wink:`)

/** Names to type, where an emoji's first word isn't its own or there's a better known one (as in
 *  other chat apps): its name, then others it's known by. The rest go by their first word. */
const NAMES = `
😅 sweat_smile
😂 joy lol
🙂 slightly_smiling
🙃 upside_down
🥰 smiling_hearts
😍 heart_eyes
🤩 star_struck
😘 kissing_heart kiss
😜 winking_tongue
🤑 money_mouth
🤭 hand_over_mouth oops
🤐 zipper_mouth
🤨 raised_eyebrow
😶 no_mouth
🙄 rolling_eyes eye_roll
🤧 sneezing achoo
🥵 hot_face
🥶 cold_face
😵 dizzy_face
🤯 exploding_head mind_blown
🥳 partying party
😎 sunglasses cool
🙁 slightly_frowning frown
😮 open_mouth wow
🥺 pleading puppy_eyes
😈 smiling_devil
💩 poop
😺 smiley_cat
🙈 see_no_evil
🙉 hear_no_evil
🙊 speak_no_evil
❤️ heart red_heart
🧡 orange_heart
💛 yellow_heart
💚 green_heart
💙 blue_heart
💜 purple_heart
🖤 black_heart
🤍 white_heart
💔 broken_heart
💕 two_hearts
💯 100 hundred
💥 boom
💫 dizzy
💬 speech_bubble
👋 wave
🤚 raised_back_of_hand
✋ raised_hand high_five
👌 ok_hand ok
🤌 pinched_fingers
✌️ victory peace
🤞 crossed_fingers fingers_crossed
🤟 love_you
🤘 rock_on
🤙 call_me
👈 point_left
👉 point_right
👆 point_up
👇 point_down
☝️ index_up
👍 thumbsup thumbs_up +1
👎 thumbsdown thumbs_down -1
✊ raised_fist
👊 fist_bump punch
🙌 raised_hands hooray
👐 open_hands
🤲 palms_up
🙏 pray thanks please
✍️ writing_hand
💪 muscle
🧓 older_person
👴 old_man
👵 old_woman
🙋 raising_hand
💁 tipping_hand
🧑‍⚕️ health_worker doctor
👮 police_officer
🕺 man_dancing
🐾 paw_prints
🎄 christmas_tree
🌲 evergreen_tree
🌴 palm_tree
🍀 four_leaf_clover
🍁 maple_leaf
🍂 fallen_leaves
🌸 cherry_blossom
🌞 sun_face
⛅ partly_cloudy
🌊 ocean
🌟 glowing_star
🍳 fried_egg
🌭 hot_dog
🍦 ice_cream
🎂 birthday_cake birthday
☕ coffee
🏈 american_football
🏓 ping_pong
🏋️ weight_lifting
🥇 gold_medal
🥈 silver_medal
🥉 bronze_medal
🎉 tada party_popper
🎃 jack_o_lantern pumpkin
🎮 video_game
🧩 puzzle_piece
🎯 target bullseye
🎵 music_note
🚒 fire_engine
🚂 locomotive
🚦 traffic_light
🏡 house_with_garden
🏢 office
🗽 statue_of_liberty
🌉 bridge_at_night
🌃 night_city
🎡 ferris_wheel
🖥️ desktop_computer
🖱️ computer_mouse
💾 floppy_disk
🎥 movie_camera
💸 money_with_wings
💰 money_bag
💳 credit_card
🧪 test_tube
🧻 toilet_paper
🛒 shopping_cart
📨 incoming_envelope
📩 envelope_with_arrow
📍 round_pushpin
📆 tear_off_calendar
🗓️ spiral_calendar
📊 bar_chart
📈 chart_up
📉 chart_down
📖 open_book
🔍 magnifying_glass search
🔕 no_bell
⏰ alarm_clock
🗑️ wastebasket trash
✅ check white_check_mark done
✔️ check_mark
☑️ ballot_box
❌ x cross_mark
❎ cross_button
❓ question
❗ exclamation important
‼️ double_exclamation
⛔ no_entry
🛑 stop_sign
🆕 new
🆗 ok_button
🆒 cool_button
🆓 free
🔴 red_circle
🟠 orange_circle
🟡 yellow_circle
🟢 green_circle
🔵 blue_circle
🟣 purple_circle
⚫ black_circle
⚪ white_circle
⬆️ up_arrow
⬇️ down_arrow
⬅️ left_arrow
➡️ right_arrow
↩️ reply_arrow
🔄 arrows refresh
™️ tm trademark
🅰️ a_button
🏁 checkered_flag chequered_flag
🚩 red_flag
🏳️ white_flag
🏳️‍🌈 rainbow_flag
`;
const NAMED = new Map(
  NAMES.trim()
    .split('\n')
    .map((l) => l.split(' '))
    .map(([e, ...names]) => [e!, names]),
);
const namesOf = (x: Emoji): string[] => NAMED.get(x.e) ?? [x.w.split(' ')[0]!];
const BY_NAME = new Map(ALL.flatMap((x) => namesOf(x).map((n) => [n, x.e] as const)));
const NAME_OF = new Map(ALL.map((x) => [x.e, namesOf(x)[0]!]));

/** What to type for `e`, without the colons. */
export const emojiName = (e: string): string | undefined => NAME_OF.get(e);

/** The name being typed at the end of `before` (the text up to the cursor), and where its colon
 *  is. The colon starts a word, so a time, a link or "Note:" isn't one, and there are two
 *  characters after it with a letter among them (or +1, -1), so ":)", ":D" and ":30" aren't. */
export function typedEmoji(before: string): { name: string; at: number } | null {
  const m = /(?:^|[\s([{"'“‘«\u2013\u2014])(:([a-z0-9_+-]{2,30}))$/i.exec(before);
  if (!m || !/[a-z]|^[+-]1$/i.test(m[2]!)) return null;
  return { name: m[2]!.toLowerCase(), at: before.length - m[1]!.length };
}

/** The emoji whose whole name, between colons, ends `before`, and where its first colon is. */
export function namedEmoji(before: string): { e: string; at: number } | null {
  const m = /(?:^|[\s([{"'“‘«\u2013\u2014]|\p{Extended_Pictographic}\ufe0f?)(:([a-z0-9_+-]{1,30}):)$/iu.exec(before);
  const e = m && BY_NAME.get(m[2]!.toLowerCase());
  return e ? { e, at: before.length - m[1]!.length } : null;
}

/** At most `max` emoji for a name being typed: the one it names, then those whose names start
 *  with it (the shortest first), those with a part that does, and those found by another word. */
export function suggestEmoji(name: string, max = 6): { e: string; name: string }[] {
  const q = name.toLowerCase();
  const words = q.split('_').filter(Boolean);
  if (!words.length) return [];
  const rank = (x: Emoji): [number, string] | null => {
    const names = namesOf(x);
    if (names.includes(q)) return [0, q];
    const starts = names.find((n) => n.startsWith(q));
    if (starts) return [1, starts];
    if (names.some((n) => words.every((w) => n.split('_').some((p) => p.startsWith(w))))) return [2, names[0]!];
    return words.every((w) => x.w.split(' ').some((o) => o.startsWith(w))) ? [3, names[0]!] : null;
  };
  return ALL.map((x) => ({ e: x.e, r: rank(x) }))
    .filter((x): x is { e: string; r: [number, string] } => !!x.r)
    .sort((a, b) => a.r[0] - b.r[0] || (a.r[0] === 1 ? a.r[1].length - b.r[1].length : 0))
    .slice(0, max)
    .map((x) => ({ e: x.e, name: x.r[1] }));
}
