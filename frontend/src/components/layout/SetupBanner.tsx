'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { ShieldAlert, AlertTriangle, ExternalLink, X } from 'lucide-react'
import { ArrowEnd } from '@/components/ui/directional-icons'
import { useTranslation } from '@/lib/hooks/use-translation'
import { useCredentialStatus, useEnvStatus } from '@/lib/hooks/use-credentials'

const DISMISSED_MIGRATION_KEY = 'open-notebook.dismissed-migration-providers'

export function SetupBanner() {
  const { t } = useTranslation()
  const { data: credentialStatus } = useCredentialStatus()
  const { data: envStatus } = useEnvStatus()
  const [dismissedKey, setDismissedKey] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null
    try {
      return window.localStorage.getItem(DISMISSED_MIGRATION_KEY)
    } catch {
      return null
    }
  })

  const encryptionReady = credentialStatus?.encryption_configured ?? true

  const providersToMigrate = useMemo(() => {
    if (!envStatus || !credentialStatus) return []
    const providers: string[] = []
    for (const provider in envStatus) {
      if (envStatus[provider] && credentialStatus.source[provider] === 'environment') {
        providers.push(provider)
      }
    }
    return providers.sort()
  }, [envStatus, credentialStatus])

  const providersKey = providersToMigrate.join(',')

  if (encryptionReady && (providersToMigrate.length === 0 || dismissedKey === providersKey)) {
    return null
  }

  if (!encryptionReady) {
    return (
      <div className="px-4 pt-3">
        <Alert className="border-destructive/30 bg-destructive-tint">
          <ShieldAlert className="h-4 w-4 text-destructive" />
          <AlertTitle className="text-destructive">
            {t('setupBanner.encryptionRequired')}
          </AlertTitle>
          <AlertDescription className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between text-destructive">
            <span>{t('setupBanner.encryptionRequiredDescription')}</span>
            <a
              href="https://github.com/lfnovo/open-notebook/blob/main/docs/3-USER-GUIDE/api-configuration.md#encryption-setup"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center shrink-0 text-sm font-medium underline underline-offset-2 hover:text-destructive/80"
            >
              {t('setupBanner.viewDocs')}
              <ExternalLink className="ms-1 h-3 w-3" />
            </a>
          </AlertDescription>
        </Alert>
      </div>
    )
  }

  const handleDismissMigration = () => {
    setDismissedKey(providersKey)
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(DISMISSED_MIGRATION_KEY, providersKey)
      } catch {
        /* ignore storage errors */
      }
    }
  }

  return (
    <div className="px-4 pt-3">
      <Alert className="border-warn/30 bg-warn-tint">
        <AlertTriangle className="h-4 w-4 text-warn" />
        <AlertTitle className="text-warn">
          {t('setupBanner.migrationAvailable')}
        </AlertTitle>
        <AlertDescription className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-warn">
            {t('setupBanner.migrationDescription', { count: providersToMigrate.length })}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              variant="outline"
              size="sm"
              asChild
              className="shrink-0 border-warn text-warn hover:bg-warn-tint"
            >
              <Link href="/settings/models">
                {t('setupBanner.goToSettings')}
                <ArrowEnd className="ms-2 h-4 w-4" />
              </Link>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={handleDismissMigration}
              className="h-8 w-8 text-warn hover:bg-warn-tint"
              aria-label="Dismiss migration banner"
              title="Dismiss"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        </AlertDescription>
      </Alert>
    </div>
  )
}
