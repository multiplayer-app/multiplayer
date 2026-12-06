import { Joi } from '@multiplayer/util'
import {
  IssueCategoryEnum,
  IssueIgnoreRuleField,
  IssueIgnoreRuleMatch,
} from '@multiplayer/types'
import { getIgnoreRuleRegexError, MAX_REGEX_IGNORE_RULES } from '../../../libs/issue-filter.lib'

export const MAX_ISSUE_IGNORE_RULES = 100

export const issueIgnoreRuleSchema = Joi.object({
  _id: Joi.string().hex().length(24),
  field: Joi.string().valid(...Object.values(IssueIgnoreRuleField)).required(),
  match: Joi.string().valid(...Object.values(IssueIgnoreRuleMatch)).required(),
  value: Joi.string().trim().min(1).max(500).required()
    .when('match', {
      is: IssueIgnoreRuleMatch.REGEX,
      then: Joi.custom((value, helpers) => {
        const error = getIgnoreRuleRegexError(value)
        return error ? helpers.message({ custom: `"value" ${error}` }) : value
      }),
    }),
  enabled: Joi.boolean(),
})

export const getGlobalIssuesSettingsSchema = Joi.object({
  params: Joi.object({
    workspaceId: Joi.string().hex().length(24).required(),
    projectId: Joi.string().hex().length(24).required(),
  }).required(),
})

export const updateGlobalIssuesSettingsSchema = Joi.object({
  params: Joi.object({
    workspaceId: Joi.string().hex().length(24).required(),
    projectId: Joi.string().hex().length(24).required(),
  }).required(),
  body: Joi.object({
    createOnlyForCategories: Joi.array().items(
      Joi.string().valid(...Object.values(IssueCategoryEnum)),
    ),
    ignoreClientErrors: Joi.boolean(),
    ignoreKnownNoise: Joi.boolean(),
    ignoreRules: Joi.array().items(issueIgnoreRuleSchema).max(MAX_ISSUE_IGNORE_RULES)
      .custom((rules: { match: string }[], helpers) => (
        rules.filter(({ match }) => match === IssueIgnoreRuleMatch.REGEX).length > MAX_REGEX_IGNORE_RULES
          ? helpers.message({ custom: `"ignoreRules" may hold at most ${MAX_REGEX_IGNORE_RULES} regular expressions` })
          : rules
      )),
  }).required(),
})
