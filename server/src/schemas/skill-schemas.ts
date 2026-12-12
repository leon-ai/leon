import type { Static } from '@sinclair/typebox'
import { Type } from '@sinclair/typebox'

import { REMIX_ICON_NAME_PATTERN } from '@/constants'
import { SkillBridges } from '@/core/brain/types'
import { NLPAction } from '@/core/nlp/types'
import { catalogMetadataProperties } from './catalog-metadata-schemas'
import { SkillFormat } from '@/types'

const SKILL_ACTION_ANSWERS_DESCRIPTION =
  'A reply can be a string or an object with speech and optional display text.'
const ACTION_PARAMETER_DESCRIPTION =
  'Explains the parameter to the model when it selects action arguments.'
const SKILL_ACTION_TYPE_DESCRIPTION =
  'Whether the action runs skill code (logic) or uses configured replies (dialog).'
const SKILL_DATA_TYPE_DESCRIPTION =
  'Whether the expected input is an extracted entity or the full utterance.'

const actionParametersType = Type.Recursive((self) =>
  Type.Union([
    Type.Object({}), // Base case for nested objects
    Type.String(),
    Type.Number(),
    Type.Boolean(),
    Type.Array(self), // Recursive for arrays
    Type.Literal('custom'), // Enums via literals
    Type.Object({
      type: Type.Literal('object', {
        description: 'Declares an action parameter with named child fields.'
      }),
      properties: Type.Record(Type.String(), self, {
        description: 'Definitions of child fields keyed by property name.'
      }),
      description: Type.Optional(
        Type.String({
          minLength: 8,
          maxLength: 128,
          description: ACTION_PARAMETER_DESCRIPTION
        })
      )
    }),
    Type.Object({
      type: Type.Literal('string', {
        description: 'Declares an action parameter that accepts text.'
      }),
      enum: Type.Optional(Type.Array(Type.String(), {
        description: 'Allowed text values for this parameter.'
      })),
      description: Type.Optional(
        Type.String({
          minLength: 8,
          maxLength: 128,
          description: ACTION_PARAMETER_DESCRIPTION
        })
      )
    }),
    Type.Object({
      type: Type.Literal('number', {
        description: 'Declares an action parameter that accepts a numeric value.'
      }),
      description: Type.Optional(
        Type.String({
          minLength: 8,
          maxLength: 128,
          description: ACTION_PARAMETER_DESCRIPTION
        })
      )
    })
  ])
)
const skillBridges = [
  Type.Literal(SkillBridges.Python),
  Type.Literal(SkillBridges.NodeJS),
  Type.Null()
]
const skillActionTypes = [
  Type.Literal('logic', {
    description: 'Runs the action code.'
  }),
  Type.Literal('dialog', {
    description:
      'Replies without running skill code.'
  })
]
const skillDataTypes = [
  Type.Literal('entity'),
  Type.Literal('utterance')
]
const answerTypes = Type.Union(
  [
    Type.String(),
    Type.Object({
      speech: Type.String({ description: 'Spoken form of the reply.' }),
      text: Type.Optional(Type.String({
        description: 'Written form of the reply. Speech supplies the display text when this is omitted.'
      }))
    })
  ],
  {
    description: SKILL_ACTION_ANSWERS_DESCRIPTION
  }
)
const skillCustomEnumEntityType = Type.Object(
  {
    type: Type.Literal('enum', {
      description:
        'Matches the entity against a list of values and their synonyms.'
    }),
    name: Type.String({ description: 'Name under which the action receives the matched entity.' }),
    options: Type.Record(
      Type.String({ minLength: 1 }),
      Type.Object({
        synonyms: Type.Array(Type.String({ minLength: 1 }), {
          description: 'Words or phrases that resolve to this canonical option.'
        })
      }),
      { description: 'Recognizable values and synonyms keyed by canonical option name.' }
    )
  },
  {
    additionalProperties: false
  }
)
const skillCustomRegexEntityType = Type.Object(
  {
    type: Type.Literal('regex', {
      description: 'Matches the entity with a regular expression.'
    }),
    name: Type.String({
      minLength: 1,
      description: 'Name under which the action receives the matched entity.'
    }),
    regex: Type.String({
      minLength: 1,
      description: 'Regular expression used to match text in the utterance.'
    })
  },
  {
    additionalProperties: false
  }
)
const skillCustomTrimEntityType = Type.Object(
  {
    type: Type.Literal('trim', {
      description:
        'Extracts text relative to a boundary, such as the last occurrence of "with".'
    }),
    name: Type.String({
      minLength: 1,
      description: 'Name under which the action receives the extracted entity.'
    }),
    conditions: Type.Array(
      Type.Object(
        {
          type: Type.Union([
            Type.Literal('between'),
            Type.Literal('after'),
            Type.Literal('after_first'),
            Type.Literal('after_last'),
            Type.Literal('before'),
            Type.Literal('before_first'),
            Type.Literal('before_last')
          ], {
            description: 'Where to extract text relative to the boundary phrases, including which occurrence to use.'
          }),
          from: Type.Optional(
            Type.Union([
              Type.Array(Type.String({ minLength: 1 })),
              Type.String({ minLength: 1 })
            ], {
              description: 'Starting boundary phrase or alternatives used by after and between rules.'
            })
          ),
          to: Type.Optional(
            Type.Union([
              Type.Array(Type.String({ minLength: 1 })),
              Type.String({ minLength: 1 })
            ], {
              description: 'Ending boundary phrase or alternatives used by before and between rules.'
            })
          )
        },
        {
          additionalProperties: false
        }
      ),
      { description: 'Boundary rules used to extract the entity text from an utterance.' }
    )
  },
  { additionalProperties: false }
)
const skillCustomEntityTypes = [
  Type.Array(skillCustomTrimEntityType),
  Type.Array(skillCustomRegexEntityType),
  Type.Array(skillCustomEnumEntityType)
]

export const domainSchemaObject = Type.Strict(
  Type.Object({
    name: Type.String({ minLength: 1, description: 'The name of the domain.' })
  })
)

export const skillLocaleConfigObject = Type.Strict(
  Type.Object({
    variables: Type.Optional(
      Type.Record(Type.String(), Type.String(), {
        description:
          'Values for substitution in the locale configuration.'
      })
    ),
    common_answers: Type.Optional(
      Type.Record(Type.String(), Type.Array(answerTypes), {
        description:
          'Replies shared across actions.'
      })
    ),
    widget_contents: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Union([Type.String(), Type.Array(Type.String())], {
          description:
            'Content displayed in widgets.'
        }),
        { description: 'Localized text or lists of strings keyed by widget content name.' }
      )
    ),
    actions: Type.Record(
      Type.String(),
      Type.Object({
        answers: Type.Optional(
          Type.Union([
            Type.Record(Type.String(), Type.Array(answerTypes), {
              description: SKILL_ACTION_ANSWERS_DESCRIPTION
            }),
            Type.Array(answerTypes)
          ], {
            description: 'Localized replies for the action, supplied as variants or grouped by answer key.'
          })
        ),
        missing_param_follow_ups: Type.Optional(
          Type.Record(
            Type.String(),
            Type.Array(Type.String(), {
              description:
                'Questions Leon asks when a required parameter is missing.'
            }),
            { description: 'Localized follow-up questions keyed by missing action parameter.' }
          )
        ),
        // TODO: core rewrite
        // unknown_answers: Type.Optional(Type.Array(answerTypes)),
        suggestions: Type.Optional(
          Type.Array(Type.String(), {
            description:
              'Suggested replies for the owner.'
          })
        )
      }),
      { description: 'Localized replies, follow-up questions and suggestions keyed by action name.' }
    )
  })
)
export const skillSchemaObject = Type.Strict(
  Type.Object({
    format: Type.Optional(Type.Literal(SkillFormat.LeonNative, {
      description: 'Identifies a Leon-native skill with declared actions and an optional bridge.'
    })),
    name: Type.String({ minLength: 1, description: 'The name of the skill.' }),
    icon_name: Type.String({
      minLength: 1,
      pattern: REMIX_ICON_NAME_PATTERN,
      description:
        'Icon name from https://remixicon.com. Filled icons ending with "-fill" are not allowed.'
    }),
    bridge: Type.Union(skillBridges, { description: 'Bridge SDK.' }),
    version: Type.String({
      minLength: 1,
      description: 'Version following semver.'
    }),
    description: Type.String({
      minLength: 1,
      description: 'What the skill does.'
    }),
    ...catalogMetadataProperties,
    workflow: Type.Optional(
      Type.Array(Type.String(), {
        description:
          'Actions run in order. Only the first is offered to the model to limit context usage.'
      })
    ),
    actions: Type.Record(
      Type.String(),
      Type.Object(
        {
          type: Type.Union(skillActionTypes, { description: SKILL_ACTION_TYPE_DESCRIPTION }),
          description: Type.String({
            minLength: 12,
            maxLength: 156,
            description:
              'Explains what the action does so the model can match it to a request.'
          }),
          is_loop: Type.Optional(
            Type.Boolean({
              description:
                'Repeats the action until the skill ends the loop.'
            })
          ),
          parameters: Type.Optional(
            Type.Record(Type.String(), actionParametersType, {
              description:
                'Inputs the action accepts, including values from the utterance.'
            })
          ),
          optional_parameters: Type.Optional(
            Type.Array(
              Type.String({
                minLength: 1,
                description:
                  'Name of a parameter the caller may omit. Unlisted parameters are required.'
              }),
              { description: 'Names of action parameters that may be omitted.' }
            )
          )
        },
        { additionalProperties: false }
      ),
      {
        description:
          'Actions Leon can perform with this skill.'
      }
    ),
    action_notes: Type.Optional(
      Type.Array(Type.String(), {
        description:
          'Guidance for the model about the action.'
      })
    )
  })
)
export const skillConfigSchemaObject = Type.Strict(
  Type.Object({
    variables: Type.Optional(Type.Record(Type.String(), Type.String(), {
      description: 'Named values available for substitution in the skill configuration.'
    })),
    actions: Type.Record(
      Type.String(),
      Type.Object(
        {
          type: Type.Union(skillActionTypes, { description: SKILL_ACTION_TYPE_DESCRIPTION }),
          loop: Type.Optional(
            Type.Object(
              {
                expected_item: Type.Object(
                  {
                    type: Type.Union(skillDataTypes, { description: SKILL_DATA_TYPE_DESCRIPTION }),
                    name: Type.String({ description: 'Name of the input the repeating action expects.' })
                  },
                  {
                    description:
                      'Input the action expects on each repetition.'
                  }
                )
              },
              {
                additionalProperties: false,
                description:
                  'Repeats the action on new utterances until the skill ends the loop.'
              }
            )
          ),
          http_api: Type.Optional(
            Type.Object(
              {
                entities: Type.Array(
                  Type.Object(
                    {
                      entity: Type.String({ description: 'Name of the entity accepted by the HTTP action.' }),
                      resolution: Type.Array(Type.String(), {
                        description: 'Fields available for the resolved entity value in the HTTP request.'
                      })
                    },
                    { additionalProperties: false }
                  ),
                  { description: 'Entities the caller can supply when invoking this action over HTTP.' }
                )
              },
              {
                additionalProperties: false,
                description: 'Entity inputs exposed by this action through the HTTP API.'
              }
            )
          ),
          utterance_samples: Type.Optional(
            Type.Array(Type.String(), {
              description:
                'Examples that train the NLU to recognize requests for this action.'
            })
          ),
          answers: Type.Optional(Type.Array(answerTypes, {
            description: 'Reply variants for this action.'
          })),
          unknown_answers: Type.Optional(Type.Array(answerTypes, {
            description: 'Fallback replies when Leon cannot understand the expected input for this action.'
          })),
          suggestions: Type.Optional(
            Type.Array(Type.String(), {
              description:
                'Suggested replies for the owner.'
            })
          ),
          slots: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  name: Type.String({ description: 'Name under which the action receives the collected value.' }),
                  item: Type.Object(
                    {
                      type: Type.Union(skillDataTypes, { description: SKILL_DATA_TYPE_DESCRIPTION }),
                      name: Type.String({ description: 'Name of the input that fills the slot.' })
                    },
                    {
                      additionalProperties: false,
                      description: 'Input expected before the slot is considered filled.'
                    }
                  ),
                  questions: Type.Array(Type.String(), {
                    description: 'Question variants Leon can ask to collect the missing slot value.'
                  }),
                  suggestions: Type.Optional(
                    Type.Array(Type.String(), {
                      description:
                        'Suggested answers to the slot question.'
                    })
                  )
                },
                {
                  additionalProperties: false,
                  description:
                    'The input to collect and the questions Leon can ask for it.'
                }
              ),
              {
                description:
                  'Values Leon collects before running the action.'
              }
            )
          ),
          entities: Type.Optional(Type.Union(skillCustomEntityTypes, {
            description: 'Custom entities recognized for this action, defined by trim rules, regular expressions or enum options.'
          })),
          next_action: Type.Optional(
            Type.String({
              description:
                'Action to run next using the conversation context.'
            })
          )
        },
        { additionalProperties: false }
      ),
      { description: 'Action definitions keyed by action name.' }
    ),
    answers: Type.Optional(Type.Record(Type.String(), Type.Array(answerTypes), {
      description: 'Reusable reply variants keyed by answer name across the skill.'
    })),
    widget_contents: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Union([Type.String(), Type.Array(Type.String())]),
        { description: 'Localized text or lists of strings keyed by widget content name.' }
      )
    ),
    entities: Type.Optional(Type.Record(Type.String(), Type.String(), {
      description: 'Shared entity references keyed by the name used in this skill.'
    }))
  })
)

export type DomainSchema = Static<typeof domainSchemaObject>
export type SkillSchema = Static<typeof skillSchemaObject>
export type SkillConfigSchema = Static<typeof skillConfigSchemaObject>
export type SkillLocaleConfigSchema = Static<typeof skillLocaleConfigObject>
export type SkillActionConfig = SkillSchema['actions'][NLPAction] &
  SkillLocaleConfigSchema['actions'][NLPAction]
export type SkillBridgeSchema = Static<typeof skillSchemaObject.bridge>
export type SkillCustomTrimEntityTypeSchema = Static<
  typeof skillCustomTrimEntityType
>
export type SkillCustomRegexEntityTypeSchema = Static<
  typeof skillCustomRegexEntityType
>
export type SkillCustomEnumEntityTypeSchema = Static<
  typeof skillCustomEnumEntityType
>
export type SkillAnswerConfigSchema = Static<typeof answerTypes>
