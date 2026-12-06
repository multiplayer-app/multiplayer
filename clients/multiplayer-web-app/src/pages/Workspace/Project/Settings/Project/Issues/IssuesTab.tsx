import { useEffect, useMemo, useRef, useState } from "react";
import {
  IIssueIgnoreRule,
  IProject,
  IssueCategoryEnum,
  IssueIgnoreRuleField,
  IssueIgnoreRuleMatch,
  RoleAccessAction,
  RoleProjectPermissionEntity,
  RoleType,
} from "@multiplayer/types";
import { getUserRegexError } from "@multiplayer/util-shared";
import {
  Button,
  Checkbox,
  Flex,
  Icon,
  Input,
  Select,
  Spinner,
  Stack,
  Switch,
  Text,
} from "@chakra-ui/react";
import Content from "pages/Workspace/Project/Settings/SettingsLayout/Content";
import IconButton from "shared/components/IconButton";
import LabelGroup from "shared/components/LabelGroup";
import useMessage from "shared/hooks/useMessage";
import { PlusIcon, TrashIcon } from "shared/icons";
import { usePermissions } from "shared/providers/PermissionsContext";
import {
  getGlobalIssuesSettings,
  updateGlobalIssuesSettings,
} from "shared/services/radar.service";

import IssueSettingsSection from "./IssueSettingsSection";
import { useProjectSettings } from "../ProjectSettingsContext";

type IssueSettings = Partial<IProject["settings"]["issue"]>;

// The categories errors are classified into; the enum's other values are never assigned
const ISSUE_CATEGORY_OPTIONS: { label: string; value: IssueCategoryEnum }[] = [
  { label: "Error", value: IssueCategoryEnum.ERROR },
  { label: "Exception", value: IssueCategoryEnum.EXCEPTION },
  { label: "HTTP client", value: IssueCategoryEnum.HTTP_CLIENT },
  { label: "Database query", value: IssueCategoryEnum.DB_QUERY },
];

const RULE_FIELD_LABELS: Record<IssueIgnoreRuleField, string> = {
  [IssueIgnoreRuleField.MESSAGE]: "Message",
  [IssueIgnoreRuleField.TYPE]: "Error type",
  [IssueIgnoreRuleField.SERVICE]: "Service",
  [IssueIgnoreRuleField.URL]: "URL or route",
};

const RULE_MATCH_LABELS: Record<IssueIgnoreRuleMatch, string> = {
  [IssueIgnoreRuleMatch.CONTAINS]: "contains",
  [IssueIgnoreRuleMatch.EQUALS]: "equals",
  [IssueIgnoreRuleMatch.REGEX]: "matches regex",
};

const MAX_IGNORE_RULES = 100;

const EMPTY_RULE: IIssueIgnoreRule = {
  field: IssueIgnoreRuleField.MESSAGE,
  match: IssueIgnoreRuleMatch.CONTAINS,
  value: "",
};

const getRuleError = (rule: IIssueIgnoreRule): string | undefined => {
  const value = rule.value.trim();
  if (!value) return "Enter a value";
  if (value.length > 500) return "At most 500 characters";
  if (rule.match === IssueIgnoreRuleMatch.REGEX) {
    const error = getUserRegexError(value);
    return error ? `The pattern ${error}` : undefined;
  }
  return undefined;
};

const IssuesTab = () => {
  const { workspaceId, projectId, project, onUpdate } = useProjectSettings();
  const message = useMessage();
  const { hasAccess } = usePermissions();
  const [loading, setLoading] = useState(true);
  const [settings, setSettings] = useState<IssueSettings>({});
  const [draft, setDraft] = useState<IIssueIgnoreRule>(EMPTY_RULE);
  const [showDraftError, setShowDraftError] = useState(false);
  // Saves overlap when toggles are clicked quickly: only the latest one's response is shown
  const latestSave = useRef(0);

  const canUpdate = useMemo(
    () =>
      hasAccess(
        RoleProjectPermissionEntity.ISSUE_SETTINGS,
        RoleAccessAction.UPDATE,
        RoleType.PROJECT
      ),
    [hasAccess]
  );

  const canRead = useMemo(
    () =>
      hasAccess(
        RoleProjectPermissionEntity.ISSUE_SETTINGS,
        RoleAccessAction.READ,
        RoleType.PROJECT
      ),
    [hasAccess]
  );

  useEffect(() => {
    const fetchSettings = async () => {
      if (!workspaceId || !projectId || !canRead) {
        setLoading(false);
        return;
      }

      try {
        setSettings(
          (await getGlobalIssuesSettings(workspaceId, projectId)) || {}
        );
      } catch (error) {
        message.handleError(error);
      } finally {
        setLoading(false);
      }
    };

    fetchSettings();
  }, [workspaceId, projectId, canRead, message]);

  // Saves only the settings that changed; the others may have been changed meanwhile
  const save = async (patch: IssueSettings) => {
    if (!workspaceId || !projectId || !canUpdate) return false;

    const saveId = ++latestSave.current;
    const keys = Object.keys(patch) as (keyof IssueSettings)[];
    const previous = Object.fromEntries(
      keys.map((key) => [key, settings[key]])
    ) as IssueSettings;
    setSettings((current) => ({ ...current, ...patch }));

    try {
      const saved = await updateGlobalIssuesSettings(
        workspaceId,
        projectId,
        patch
      );
      // An older response would undo a newer change on screen; the server has both
      if (saved && saveId === latestSave.current) setSettings(saved);
      message.success("Issues settings updated");
      return true;
    } catch (error) {
      // Reverts only what this save changed
      setSettings((current) => ({ ...current, ...previous }));
      message.handleError(error);
      return false;
    }
  };

  const categories = settings?.createOnlyForCategories || [];
  const rules = settings?.ignoreRules || [];
  const draftError = getRuleError(draft);

  const toggleCategory = (category: IssueCategoryEnum) =>
    save({
      // Drops categories no error is classified into, which no box can clear
      createOnlyForCategories: categories.includes(category)
        ? categories.filter(
            (selected) =>
              selected !== category &&
              ISSUE_CATEGORY_OPTIONS.some(({ value }) => value === selected)
          )
        : [
            ...categories.filter((selected) =>
              ISSUE_CATEGORY_OPTIONS.some(({ value }) => value === selected)
            ),
            category,
          ],
    });

  const addRule = async () => {
    if (draftError) {
      setShowDraftError(true);
      return;
    }

    const saved = await save({
      ignoreRules: [...rules, { ...draft, value: draft.value.trim() }],
    });
    if (saved) {
      setDraft(EMPTY_RULE);
      setShowDraftError(false);
    }
  };

  const updateRule = (index: number, rule: IIssueIgnoreRule) =>
    save({
      ignoreRules: rules.map((existing, i) => (i === index ? rule : existing)),
    });

  const removeRule = (index: number) =>
    save({ ignoreRules: rules.filter((_, i) => i !== index) });

  return (
    <Content title="Issues">
      <Stack spacing="0" gap={{ base: "6", md: "10" }}>
        {canRead ? (
          loading ? (
            <Spinner size="sm" />
          ) : (
            <>
              <Stack gap="4">
                <Flex
                  gap="4"
                  alignItems="center"
                  justifyContent="space-between"
                >
                  <LabelGroup
                    label="Ignore client errors"
                    description="Requests your services answered with a 4xx status (validation failed, not found, unauthorized) are the caller's mistake, not a defect. A 4xx your services got from another service is still an issue."
                  />
                  <Switch
                    colorScheme="brand"
                    isChecked={settings?.ignoreClientErrors !== false}
                    isDisabled={!canUpdate}
                    onChange={(e) =>
                      save({ ignoreClientErrors: e.target.checked })
                    }
                  />
                </Flex>
                <Flex
                  gap="4"
                  alignItems="center"
                  justifyContent="space-between"
                >
                  <LabelGroup
                    label="Ignore known noise"
                    description="Errors no team fixes: failed cloud metadata and telemetry probes (metadata.google.internal, New Relic, Sentry, Datadog), browser ResizeObserver loop warnings and opaque cross-origin script errors."
                  />
                  <Switch
                    colorScheme="brand"
                    isChecked={settings?.ignoreKnownNoise !== false}
                    isDisabled={!canUpdate}
                    onChange={(e) =>
                      save({ ignoreKnownNoise: e.target.checked })
                    }
                  />
                </Flex>
              </Stack>

              <Stack gap="4">
                <LabelGroup
                  label="Create issues for these kinds of errors"
                  description="With none selected, every kind creates issues."
                />
                <Stack spacing={2}>
                  {ISSUE_CATEGORY_OPTIONS.map((option) => (
                    <Checkbox
                      size="sm"
                      key={option.value}
                      isChecked={categories.includes(option.value)}
                      onChange={() => toggleCategory(option.value)}
                      isDisabled={!canUpdate}
                    >
                      {option.label}
                    </Checkbox>
                  ))}
                </Stack>
              </Stack>

              <Stack gap="4">
                <LabelGroup
                  label="Ignore rules"
                  description="Errors that match an enabled rule never become issues. Text is compared case-insensitively, with the message and URL as recorded and as shown on issues (ids replaced). Regular expressions use RE2 syntax: no back-references or lookaround."
                />
                {rules.length ? (
                  <Stack gap="2">
                    {rules.map((rule, index) => (
                      <Flex
                        key={rule._id || index}
                        gap="3"
                        p="2"
                        alignItems="center"
                        border="1px solid"
                        borderColor="border.primary"
                        borderRadius="md"
                      >
                        <Switch
                          size="sm"
                          colorScheme="brand"
                          isChecked={rule.enabled !== false}
                          isDisabled={!canUpdate}
                          onChange={(e) =>
                            updateRule(index, {
                              ...rule,
                              enabled: e.target.checked,
                            })
                          }
                        />
                        <Text fontSize="sm" flex="1" minW="0" noOfLines={1}>
                          {RULE_FIELD_LABELS[rule.field]}{" "}
                          <Text as="span" color="muted">
                            {RULE_MATCH_LABELS[rule.match]}
                          </Text>{" "}
                          <Text as="span" fontFamily="mono">
                            {rule.value}
                          </Text>
                        </Text>
                        {canUpdate ? (
                          <IconButton
                            size="sm"
                            variant="ghost"
                            label="Remove"
                            icon={
                              <Icon as={TrashIcon} boxSize="4" color="muted" />
                            }
                            onClick={() => removeRule(index)}
                          />
                        ) : null}
                      </Flex>
                    ))}
                  </Stack>
                ) : (
                  <Text fontSize="sm" color="muted">
                    No ignore rules.
                  </Text>
                )}

                {canUpdate ? (
                  <Stack gap="1">
                    <Flex gap="2" flexWrap="wrap">
                      <Select
                        size="sm"
                        w="150px"
                        value={draft.field}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            field: e.target.value as IssueIgnoreRuleField,
                          })
                        }
                      >
                        {Object.values(IssueIgnoreRuleField).map((field) => (
                          <option key={field} value={field}>
                            {RULE_FIELD_LABELS[field]}
                          </option>
                        ))}
                      </Select>
                      <Select
                        size="sm"
                        w="150px"
                        value={draft.match}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            match: e.target.value as IssueIgnoreRuleMatch,
                          })
                        }
                      >
                        {Object.values(IssueIgnoreRuleMatch).map((match) => (
                          <option key={match} value={match}>
                            {RULE_MATCH_LABELS[match]}
                          </option>
                        ))}
                      </Select>
                      <Input
                        size="sm"
                        flex="1"
                        minW="200px"
                        maxLength={500}
                        placeholder={
                          draft.match === IssueIgnoreRuleMatch.REGEX
                            ? "^Request aborted"
                            : "ECONNRESET"
                        }
                        value={draft.value}
                        isInvalid={showDraftError && !!draftError}
                        onChange={(e) =>
                          setDraft({ ...draft, value: e.target.value })
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") addRule();
                        }}
                      />
                      <Button
                        size="sm"
                        leftIcon={<Icon as={PlusIcon} />}
                        onClick={addRule}
                        isDisabled={rules.length >= MAX_IGNORE_RULES}
                      >
                        Add rule
                      </Button>
                    </Flex>
                    {showDraftError && draftError ? (
                      <Text fontSize="xs" color="red.500">
                        {draftError}
                      </Text>
                    ) : null}
                  </Stack>
                ) : null}
              </Stack>
            </>
          )
        ) : null}
        <IssueSettingsSection
          workspaceId={workspaceId}
          projectId={projectId}
          project={project}
          onUpdate={onUpdate}
        />
      </Stack>
    </Content>
  );
};

export default IssuesTab;
