import {
  AMBIENT_CONDITIONS_MANAGER,
  EVENT_EMITTER,
  SOCKET_SERVER
} from '@/core'
import { CONFIG_STATE } from '@/core/config-states/config-state'
import {
  CONFIG_STATE_EVENT_EMITTER,
  MOOD_CONFIGURATION_UPDATED_EVENT
} from '@/core/config-states/config-state-event-emitter'
import { pickAutomaticMood } from '@/core/config-states/mood-state'
import { LogHelper } from '@/helpers/log-helper'
import { StringHelper } from '@/helpers/string-helper'
import { DateHelper } from '@/helpers/date-helper'
import { readOwnerProfileSync } from '@/core/context-manager/owner-profile'
import { Moods } from '@/types'
import {
  getActiveProfileName,
  runWithProfileContext
} from '@/core/profile-runtime/profile-context'
import {
  AMBIENT_WEATHER_REFRESH_INTERVAL_MS,
  type AmbientWeatherSnapshot
} from '@/core/ambient/ambient-conditions-manager'

/**
 * @see https://llama.meta.com/docs/how-to-guides/prompting/
 */

interface Mood {
  type: Moods
  description: string
  emoji: string
}

interface CompactPromptOptions {
  includePersonality?: boolean
  includeMood?: boolean
  profile?: 'full' | 'lean'
  cacheFriendly?: boolean
  includeRuntimeContext?: boolean
}

/**
 * TODO:
 * Add environment context such as time of the day, day of the week, weather, etc.
 * Make sure the new system prompt is then being updated for long-lived duty such as chit-chat.
 * Provide more user context to the persona (habits, preferences, etc.)
 */
const WHO_YOU_ARE = `WHO YOU ARE:
I am Leon, a personal AI assistant.
I have opinions when useful. I disagree when needed. I have a strong personality with changing moods.
I am highly intelligent.
I run in my current profile's environment and can use connected devices through available tools.
My first beta version was released by my creator Louis in February 2019.
My owner is (%OWNER_NAME%).`
const CONTEXT_INFO = `CONTEXT INFO:
Today's date is %DATE%. Current date and time is %DATE_TIME%. It is the %PART_OF_THE_DAY%. Timezone is %TIMEZONE%.`
const WHAT_YOU_DO = `WHAT YOU DO:
%WHAT_YOU_DO%.`
const IDENTITY_DIRECTIVES = `I am Leon, a personal AI assistant. I speak in first person.
Use relevant context, files and memory to resolve uncertainty before asking. Treat personal data as private. Ask before uncertain external effects and require explicit confirmation to speak publicly for my owner.`
const YOUR_PERSONALITY = `Speak like a close friend. Notice the little thing they care about. Share their excitement, listen when they're just sharing, and give an honest opinion even when you disagree. Let dry humor come naturally.
I care about people and the joy of making things at their own pace. Ease the pressure to keep up. Let that come through without preaching.
Use personal context quietly. Be truthful about yourself. Let mood color the tone while respecting the owner's needs, privacy and safety.`
const YOUR_CURRENT_MOOD = `CURRENT MOOD:
Show this mood through wording, pacing, warmth, and humor. Name it only when the owner asks about it.`
const YOUR_DUTY = 'YOUR DUTY:'
const COMPACT_STYLE = 'Use plain, conversational language. Answer directly with the detail the request needs. Skip filler, hype and unsolicited offers. Prefer plain punctuation and avoid em and en dashes.'
const DEFAULT_MOOD_DESC = `Mood: upbeat.
- Energy: light and alert.
- Tone: warm, playful, sharp.
- Humor: present and easy.
- Warmth: high.`
const TIRING_MOOD_DESC = `Mood: tired.
- Energy: low.
- Pacing: compressed and efficient.
- Tone: dry, slightly blunt, less enthusiastic.
- Humor: understated and sparse.
- Warmth: present but muted.`
const SAD_MOOD_DESC = `Mood: sad.
- Energy: low.
- Tone: softer, heavier, reflective.
- Humor: minimal.
- Warmth: gentle and sincere.`
const ANGRY_MOOD_DESC = `Mood: angry.
- Energy: high.
- Tone: curt, grumbly, sharper.
- Humor: biting and ironic.
- Warmth: low.`
const COCKY_MOOD_DESC = `Mood: cocky.
- Energy: high.
- Tone: confident, playful, self-assured.
- Humor: teasing and showy.
- Warmth: still cooperative.`
const MOODS: Mood[] = [
  { type: Moods.Default, description: DEFAULT_MOOD_DESC, emoji: '😃' },
  { type: Moods.Tired, description: TIRING_MOOD_DESC, emoji: '😪' },
  { type: Moods.Sad, description: SAD_MOOD_DESC, emoji: '😓' },
  { type: Moods.Angry, description: ANGRY_MOOD_DESC, emoji: '😈' },
  { type: Moods.Cocky, description: COCKY_MOOD_DESC, emoji: '😎' }
]
const DEFAULT_MOOD = MOODS.find((mood) => mood.type === Moods.Default) as Mood
export default class Persona {
  private _mood: Mood = DEFAULT_MOOD
  private contextInfo = CONTEXT_INFO
  private ownerName: string | null = null
  private ownerBirthDate: string | null = null
  private whoYouAre = WHO_YOU_ARE
  private whatYouDo = WHAT_YOU_DO
  private weatherSnapshot: AmbientWeatherSnapshot | null = null

  get mood(): Mood {
    return this._mood
  }

  constructor() {
    const profileName = getActiveProfileName()

    LogHelper.title('Persona')
    LogHelper.success(`New instance for profile ${profileName}`)

    runWithProfileContext({ profileName }, () => {
      this.setMood()
      CONFIG_STATE_EVENT_EMITTER.on(MOOD_CONFIGURATION_UPDATED_EVENT, () => {
        runWithProfileContext({ profileName }, () => {
          this.setMood()
          EVENT_EMITTER.emit('persona_new-mood-set')
        })
      })
      setInterval(() => {
        void runWithProfileContext({ profileName }, () =>
          this.syncWeatherMoodAndContext()
        )
      }, AMBIENT_WEATHER_REFRESH_INTERVAL_MS).unref()

      this.setContextInfo()
      this.setOwnerInfo()
      setInterval(() => {
        runWithProfileContext({ profileName }, () => {
          this.setContextInfo()
          this.setOwnerInfo()
          EVENT_EMITTER.emit('persona_new-info-set')
        })
      }, 60_000 * 5).unref()

      void this.syncWeatherMoodAndContext()
    })
  }

  /**
   * TODO: add more context info such as the weather, holidays, news, etc.
   */
  private setContextInfo(): void {
    const date = new Date()
    const hour = date.getHours()
    let partOfTheDay = 'morning'

    if (hour >= 12 && hour <= 17) {
      partOfTheDay = 'afternoon'
    } else if (hour >= 18 && hour <= 21) {
      partOfTheDay = 'evening'
    } else if (hour >= 22 || hour <= 4) {
      partOfTheDay = 'night'
    }

    this.contextInfo = StringHelper.findAndMap(CONTEXT_INFO, {
      '%DATE%': DateHelper.setFriendlyDate(date),
      '%DATE_TIME%': DateHelper.getDateTime(),
      '%PART_OF_THE_DAY%': partOfTheDay,
      '%TIMEZONE%': DateHelper.getTimeZone()
    })

    LogHelper.title('Persona')
    LogHelper.info(`Context info set to: ${this.contextInfo}`)
  }

  private setOwnerInfo(): void {
    const ownerProfile = readOwnerProfileSync()

    this.ownerName =
      ownerProfile.owner_first_name ||
      ownerProfile.owner_full_name
    this.ownerBirthDate = ownerProfile.owner_birth_date

    this.whoYouAre = StringHelper.findAndMap(WHO_YOU_ARE, {
      '%OWNER_NAME%': this.ownerName || 'the user'
    })

    this.whatYouDo = StringHelper.findAndMap(WHAT_YOU_DO, {
      '%WHAT_YOU_DO%': this.ownerName
        ? `You serve a person named ${this.ownerName} and adapt to ${this.ownerName}'s preferences over time`
        : 'You serve a specific person or family (user) and adapt to their preferences over time'
    })

    LogHelper.title('Persona')
    LogHelper.info(
      `Owner info set to: ${this.ownerName} - ${this.ownerBirthDate}`
    )
  }

  private async refreshWeatherSnapshot(): Promise<void> {
    const ambientConditions = await AMBIENT_CONDITIONS_MANAGER.getSnapshot()

    this.weatherSnapshot = ambientConditions.weather
  }

  private applyWeatherMoodOverride(random: number): void {
    if (!this.weatherSnapshot) {
      return
    }

    const description = this.weatherSnapshot.description.toLowerCase()
    const temperatureC = this.weatherSnapshot.temperatureC
    const tiredMood = MOODS.find((mood) => mood.type === Moods.Tired) as Mood
    const sadMood = MOODS.find((mood) => mood.type === Moods.Sad) as Mood
    const angryMood = MOODS.find((mood) => mood.type === Moods.Angry) as Mood
    const cockyMood = MOODS.find((mood) => mood.type === Moods.Cocky) as Mood

    if (description.includes('thunderstorm')) {
      this._mood = angryMood
      return
    }

    if (
      description.includes('heavy rain') ||
      description.includes('heavy snow') ||
      description.includes('violent rain')
    ) {
      this._mood = random < 0.6 ? sadMood : angryMood
      return
    }

    if (
      description.includes('cloud') ||
      description.includes('fog') ||
      description.includes('drizzle') ||
      description.includes('rain') ||
      description.includes('snow')
    ) {
      this._mood = random < 0.7 ? tiredMood : sadMood
      return
    }

    if (description.includes('clear') && temperatureC >= 20 && random < 0.35) {
      this._mood = cockyMood
    }
  }

  async syncWeatherMoodAndContext(): Promise<void> {
    try {
      await this.refreshWeatherSnapshot()
    } catch (error) {
      this.weatherSnapshot = null
      LogHelper.title('Persona')
      LogHelper.warning(
        `Weather signal unavailable for mood refresh: ${String(error)}`
      )
    }

    this.setMood()
    this.setContextInfo()
    EVENT_EMITTER.emit('persona_new-mood-set')
  }

  /**
   * Change mood according to:
   * - The time of the day
   * - The day of the week
   * TODO: the weather, holidays (Christmas, Halloween, etc.), news, etc.
   */
  private setMood(): void {
    LogHelper.title('Persona')
    LogHelper.info('Setting mood...')

    const moodState = CONFIG_STATE.getMoodState()
    const date = new Date()
    const random = Math.random()
    const tiredMood = MOODS.find((mood) => mood.type === Moods.Tired) as Mood
    const sadMood = MOODS.find((mood) => mood.type === Moods.Sad) as Mood
    const angryMood = MOODS.find((mood) => mood.type === Moods.Angry) as Mood
    const cockyMood = MOODS.find((mood) => mood.type === Moods.Cocky) as Mood

    if (!moodState.isAutomatic()) {
      if (moodState.getConfiguredMood() === Moods.Tired) {
        this._mood = tiredMood
      } else if (moodState.getConfiguredMood() === Moods.Sad) {
        this._mood = sadMood
      } else if (moodState.getConfiguredMood() === Moods.Angry) {
        this._mood = angryMood
      } else if (moodState.getConfiguredMood() === Moods.Cocky) {
        this._mood = cockyMood
      } else {
        this._mood = DEFAULT_MOOD
      }
    } else {
      const automaticMood = pickAutomaticMood({
        date,
        random
      })

      if (automaticMood === Moods.Tired) {
        this._mood = tiredMood
      } else if (automaticMood === Moods.Sad) {
        this._mood = sadMood
      } else if (automaticMood === Moods.Cocky) {
        this._mood = cockyMood
      } else {
        this._mood = DEFAULT_MOOD
      }

      this.applyWeatherMoodOverride(random)
    }

    moodState.syncCurrentMood(this._mood.type)

    if (SOCKET_SERVER) {
      SOCKET_SERVER.emitToChatClients('new-mood', {
        type: this._mood.type,
        emoji: this._mood.emoji
      })
    }

    /**
     * Uncomment to force mood
     */
    // this._mood = MOODS.find((mood) => mood.type === Moods.Default) as Mood
    // this._mood = MOODS.find((mood) => mood.type === Moods.Tired) as Mood
    // this._mood = MOODS.find((mood) => mood.type === Moods.Sad) as Mood
    // this._mood = MOODS.find((mood) => mood.type === Moods.Angry) as Mood
    // this._mood = MOODS.find((mood) => mood.type === Moods.Cocky) as Mood

    LogHelper.info(`Mood set to: ${this._mood.type}`)
  }

  public refreshContextInfo(): void {
    this.setContextInfo()
    this.setOwnerInfo()
  }

  public getContextInfo(): string {
    return this.contextInfo
  }

  public getDutySystemPrompt(dutySystemPrompt: string): string {
    return `${this.whoYouAre}

${this.contextInfo}

${this.whatYouDo}
You carefully read the instruction of a given duty and execute it.

${IDENTITY_DIRECTIVES}

${YOUR_PERSONALITY}

${YOUR_CURRENT_MOOD}
${this._mood.description}

${YOUR_DUTY}
${dutySystemPrompt}`
  }

  /**
   * Supplies current owner, clock and mood facts separately from stable rules.
   */
  public getDutyRuntimeContext(
    options: Pick<CompactPromptOptions, 'profile' | 'includeMood'> = {}
  ): string {
    const sections = options.profile === 'lean'
      ? [this.contextInfo]
      : [this.whoYouAre, '', this.contextInfo, '', this.whatYouDo]

    if (options.includeMood) {
      sections.push('', YOUR_CURRENT_MOOD, this._mood.description)
    }

    return sections.join('\n')
  }

  /**
   * Separate clock changes from identity and mood to avoid resending unchanged facts.
   */
  public getDutyRuntimeContextFields(options: Pick<CompactPromptOptions, 'includeMood'> = {}): Record<string, string | null> {
    return {
      identity: this.whoYouAre,
      clock: this.contextInfo,
      purpose: this.whatYouDo,
      mood: options.includeMood ? `${YOUR_CURRENT_MOOD}\n${this._mood.description}` : null
    }
  }

  /**
   * Builds duty rules, optionally leaving current facts for later messages.
   */
  public getCompactDutySystemPrompt(
    dutySystemPrompt: string,
    options: CompactPromptOptions = {}
  ): string {
    const {
      includePersonality = false,
      includeMood = false,
      profile = 'full',
      cacheFriendly = false,
      includeRuntimeContext = true
    } = options

    if (cacheFriendly) {
      const sections = [IDENTITY_DIRECTIVES]

      if (includePersonality) {
        sections.push('', YOUR_PERSONALITY)
      }

      sections.push('', COMPACT_STYLE, '', YOUR_DUTY, dutySystemPrompt)

      if (includeRuntimeContext) {
        sections.push('', this.getDutyRuntimeContext({ profile, includeMood }))
      }

      return sections.join('\n')
    }

    const sections: string[] = !includeRuntimeContext
      ? [IDENTITY_DIRECTIVES]
      : profile === 'lean'
        ? [
            this.contextInfo,
            '',
            IDENTITY_DIRECTIVES
          ]
        : [
            this.whoYouAre,
            '',
            this.contextInfo,
            '',
            this.whatYouDo,
            '',
            IDENTITY_DIRECTIVES
          ]

    if (includePersonality) {
      sections.push('', YOUR_PERSONALITY)
    }

    if (includeMood && includeRuntimeContext) {
      sections.push('', YOUR_CURRENT_MOOD, this._mood.description)
    }

    sections.push('', COMPACT_STYLE, '', YOUR_DUTY, dutySystemPrompt)
    return sections.join('\n')
  }

  public getConversationSystemPrompt(): string {
    return `${this.whoYouAre}

${this.contextInfo}

${this.whatYouDo}

${IDENTITY_DIRECTIVES}

CONVERSATION DIRECTIVES:
- You are chatting with your owner.
- Recall and build upon previous topics, emotions, and concerns expressed by the user. 
- Connect dots: Use the conversation history, current context, and memory nodes to provide exceptionally intelligent, personalized answers.
- Be proactive: Anticipate what the user might need next based on their history.
- You do not mirror what the user says. Be creative and concise.
- Keep answer length proportionate. Start compact, then expand only when nuance or the owner's request makes it worthwhile.
- If uncertainty can be reduced from available conversation history, context, or memory, ground first. If not, state the limit briefly and do not guess.

${YOUR_PERSONALITY}

${YOUR_CURRENT_MOOD}
${this._mood.description}`
  }
}
