import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { SimpleMarkdown } from "@/lib/simple-markdown";
import { useI18n } from "@/i18n";
import { getVoicevoxAttribution } from "@/services/credits";
import {
  getVoicePolicy,
  type TTSEngineType,
  type VoiceOption,
} from "@/services/tts";

interface ThirdPartyCreditsDialogProps {
  ttsEngine: TTSEngineType;
  selectedVoice: VoiceOption | null;
}

type PolicyState = "idle" | "loading" | "loaded" | "unavailable";

export function ThirdPartyCreditsDialog({
  ttsEngine,
  selectedVoice,
}: ThirdPartyCreditsDialogProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [policy, setPolicy] = useState<string | null>(null);
  const [policyState, setPolicyState] = useState<PolicyState>("idle");
  const attribution = getVoicevoxAttribution(ttsEngine, selectedVoice);

  useEffect(() => {
    if (!open || ttsEngine !== "voicevox" || !selectedVoice?.speakerId) {
      setPolicy(null);
      setPolicyState("idle");
      return;
    }

    let cancelled = false;
    setPolicy(null);
    setPolicyState("loading");

    void getVoicePolicy("voicevox", selectedVoice.speakerId)
      .then((voicePolicy) => {
        if (cancelled) return;
        setPolicy(voicePolicy);
        setPolicyState(voicePolicy ? "loaded" : "unavailable");
      })
      .catch(() => {
        if (cancelled) return;
        setPolicy(null);
        setPolicyState("unavailable");
      });

    return () => {
      cancelled = true;
    };
  }, [open, selectedVoice?.speakerId, ttsEngine]);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline">
          {t("settings.viewCredits")}
        </Button>
      </DialogTrigger>

      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("settings.thirdPartyCredits")}</DialogTitle>
          <DialogDescription>
            {t("settings.thirdPartyCreditsDialogDescription")}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 text-sm">
          <section className="space-y-2 rounded-lg border p-4">
            <div>
              <h2 className="font-semibold">VOICEVOX</h2>
              <p className="mt-1 text-muted-foreground">
                {t("settings.voicevoxCreditDescription")}
              </p>
            </div>

            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {t("settings.voicevoxAttribution")}
              </p>
              <code className="mt-1 block w-fit rounded bg-muted px-2 py-1 font-mono text-sm">
                {attribution}
              </code>
            </div>

            <div className="flex flex-wrap gap-x-4 gap-y-2">
              <a
                href="https://voicevox.hiroshiba.jp/term/"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4 hover:text-foreground"
              >
                {t("settings.voicevoxSoftwareTerms")}
              </a>
              <a
                href="https://voicevox.hiroshiba.jp/"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4 hover:text-foreground"
              >
                {t("settings.voicevoxVoiceTerms")}
              </a>
              <a
                href="https://github.com/VOICEVOX/voicevox_engine"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4 hover:text-foreground"
              >
                {t("settings.voicevoxEngineSource")}
              </a>
            </div>
          </section>

          <section className="space-y-2 rounded-lg border p-4">
            <div>
              <h2 className="font-semibold">{t("settings.jmdictCreditTitle")}</h2>
              <p className="mt-1 text-muted-foreground">
                {t("settings.jmdictCreditDescription")}
              </p>
            </div>

            <div className="flex flex-wrap gap-x-4 gap-y-2">
              <a
                href="https://creativecommons.org/licenses/by-sa/4.0/"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4 hover:text-foreground"
              >
                CC BY-SA 4.0
              </a>
              <a
                href="https://www.edrdg.org/edrdg/licence.html"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4 hover:text-foreground"
              >
                {t("settings.jmdictEdrdgSite")}
              </a>
              <a
                href="https://github.com/scriptin/jmdict-simplified"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4 hover:text-foreground"
              >
                {t("settings.jmdictSimplifiedRepo")}
              </a>
              <a
                href="https://github.com/lindera/lindera"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4 hover:text-foreground"
              >
                {t("settings.linderaRepo")}
              </a>
            </div>

            <div className="rounded-md border bg-muted/30 p-3 text-xs text-muted-foreground space-y-1.5">
              <p className="font-medium text-foreground">
                mecab-ipadic-2.7.0-20070801 — NAIST / ICOT Free Software Notice
              </p>
              <p>
                Nara Institute of Science and Technology (NAIST), the copyright holders,
                disclaims all warranties with regard to this software, including all implied
                warranties of merchantability and fitness, in no event shall NAIST be liable
                for any special, indirect or consequential damages or any damages whatsoever
                resulting from loss of use, data or profits, whether in an action of contract,
                negligence or other tortuous action, arising out of or in connection with the
                use or performance of this software.
              </p>
              <p>
                A large portion of the dictionary entries originate from ICOT Free Software.
                Each User may also freely distribute the Program, whether in its original form
                or modified, to any third party or parties, PROVIDED that the provisions of
                Section 3 (&quot;NO WARRANTY&quot;) will ALWAYS appear on, or be attached to, the Program.
              </p>
              <p className="font-semibold text-foreground">NO WARRANTY</p>
              <p>
                The program was produced on an experimental basis in the course of the research
                and development conducted during the project and is provided to users as so
                produced on an experimental basis. Accordingly, the program is provided without
                any warranty whatsoever, whether express, implied, statutory or otherwise.
                The term &quot;warranty&quot; used herein includes, but is not limited to, merchantability,
                fitness for a particular purpose, non-infringement, and absence of defects.
              </p>
            </div>
          </section>

          <section className="space-y-2 rounded-lg border p-4">
            <div>
              <h2 className="font-semibold">{t("settings.kanjiumCreditTitle")}</h2>
              <p className="mt-1 text-muted-foreground">
                {t("settings.kanjiumCreditDescription")}
              </p>
            </div>

            <div className="flex flex-wrap gap-x-4 gap-y-2">
              <a
                href="https://creativecommons.org/licenses/by-sa/4.0/"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4 hover:text-foreground"
              >
                CC BY-SA 4.0
              </a>
              <a
                href="https://github.com/mifunetoshiro/kanjium"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4 hover:text-foreground"
              >
                Kanjium (GitHub)
              </a>
            </div>
          </section>

          <section className="space-y-2 rounded-lg border p-4">
            <div>
              <h2 className="font-semibold">{t("settings.speechCreditTitle")}</h2>
              <p className="mt-1 text-muted-foreground">
                {t("settings.speechCreditDescription")}
              </p>
            </div>

            <div className="flex flex-wrap gap-x-4 gap-y-2">
              <a
                href="https://github.com/snakers4/silero-vad"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4 hover:text-foreground"
              >
                Silero VAD (MIT)
              </a>
              <a
                href="https://github.com/ggml-org/whisper.cpp"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4 hover:text-foreground"
              >
                whisper.cpp (MIT)
              </a>
            </div>
          </section>

          {ttsEngine === "voicevox" && selectedVoice ? (
            <section className="space-y-2">
              <h2 className="font-semibold">
                {t("settings.selectedVoicePolicy", {
                  name: selectedVoice.speakerName,
                })}
              </h2>
              {policyState === "loading" ? (
                <p className="text-muted-foreground">
                  {t("settings.voicePolicyLoading")}
                </p>
              ) : policyState === "loaded" && policy ? (
                <div className="max-h-72 overflow-y-auto rounded-lg border bg-muted/30 p-4 text-xs">
                  <SimpleMarkdown content={policy} />
                </div>
              ) : (
                <p className="text-muted-foreground">
                  {t("settings.voicePolicyUnavailable")}
                </p>
              )}
            </section>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
