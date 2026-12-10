import { useEffect, useState, type FormEvent } from 'react'

type Member = { id: string; name: string; email: string; role: 'moderator' | 'member'; joinedAt: number }
type CompanyProject = { id: string; name: string; userName: string; userEmail: string; step: number; updatedAt: number }
type CompanyData = {
  account: {
    accountId: string
    planKey: string
    subscriptionStatus: string
    seatLimit: number
    periodEnd: number | null
    companyName: string
    companyAddress: string
    templateUpdatedAt: number | null
  }
  members: Member[]
  projects: CompanyProject[]
}

const apiBaseUrl = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '')

async function companyApi<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers)
  if (typeof options.body === 'string' && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const response = await fetch(`${apiBaseUrl}${path}`, { credentials: 'include', ...options, headers })
  const payload = response.status === 204 ? null : await response.json()
  if (!response.ok) throw new Error(payload?.error || 'Request failed')
  return payload as T
}

function dateLabel(value: number | null) {
  return value ? new Date(value).toLocaleDateString('en-AU') : 'Not set'
}

export default function CompanyPanel({ onBack }: { onBack: () => void }) {
  const [data, setData] = useState<CompanyData | null>(null)
  const [companyName, setCompanyName] = useState('')
  const [companyAddress, setCompanyAddress] = useState('')
  const [memberEmail, setMemberEmail] = useState('')
  const [invitationLink, setInvitationLink] = useState('')
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)

  const load = async () => {
    const result = await companyApi<CompanyData>('/api/company')
    setData(result)
    setCompanyName(result.account.companyName)
    setCompanyAddress(result.account.companyAddress)
  }

  useEffect(() => {
    let active = true
    companyApi<CompanyData>('/api/company').then((result) => {
      if (!active) return
      setData(result)
      setCompanyName(result.account.companyName)
      setCompanyAddress(result.account.companyAddress)
    }).catch((loadError) => {
      if (active) setError(loadError instanceof Error ? loadError.message : 'Unable to load company account')
    })
    return () => { active = false }
  }, [])

  const perform = async (action: () => Promise<void>) => {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      await action()
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : 'The requested action failed')
    } finally {
      setBusy(false)
    }
  }

  const saveCompany = (event: FormEvent) => {
    event.preventDefault()
    void perform(async () => {
      await companyApi('/api/company', { method: 'PUT', body: JSON.stringify({ companyName, companyAddress }) })
      await load()
      setMessage('Company details saved.')
    })
  }

  const addMember = (event: FormEvent) => {
    event.preventDefault()
    void perform(async () => {
      const result = await companyApi<{ invitationToken: string; email: string }>('/api/company/invitations', { method: 'POST', body: JSON.stringify({ email: memberEmail }) })
      setMemberEmail('')
      setInvitationLink(`${window.location.origin}/?company_invite=${encodeURIComponent(result.invitationToken)}`)
      setMessage(`Invitation created for ${result.email}. Share this link with them; the seat is allocated when they accept.`)
    })
  }

  const removeMember = (member: Member) => {
    if (!window.confirm(`Remove ${member.name} from this company? Their projects will move to their personal account.`)) return
    void perform(async () => {
      await companyApi(`/api/company/members/${member.id}`, { method: 'DELETE' })
      await load()
      setMessage(`${member.name} was removed from the company.`)
    })
  }

  const uploadTemplate = (file: File | undefined) => {
    if (!file) return
    if (!file.name.toLowerCase().endsWith('.docx') || file.size > 10 * 1024 * 1024) {
      setError('Choose a Word .docx file that is 10 MB or smaller.')
      return
    }
    void perform(async () => {
      await companyApi('/api/company/template', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
        body: file,
      })
      await load()
      setMessage('Company Word template saved. It will be used for this company only.')
    })
  }

  const downloadTemplate = () => perform(async () => {
    const response = await fetch(`${apiBaseUrl}/api/company/template/download`, { credentials: 'include' })
    if (!response.ok) {
      const payload = await response.json()
      throw new Error(payload?.error || 'Unable to download the company template')
    }
    const url = URL.createObjectURL(await response.blob())
    const link = document.createElement('a')
    link.href = url
    link.download = 'company-planning-report-template.docx'
    link.click()
    URL.revokeObjectURL(url)
  })

  const manageSubscription = () => perform(async () => {
    const result = await companyApi<{ url: string }>('/api/billing/portal', { method: 'POST' })
    window.location.assign(result.url)
  })

  return <main className="admin-page">
    <div className="admin-heading">
      <div>
        <button className="back-link" onClick={onBack}>← Workspace</button>
        <div className="eyebrow">COMPANY ACCOUNT</div>
        <h1>Company settings</h1>
        <p>Manage company seats, projects, subscription, and the company Word template.</p>
      </div>
      {data && <div className="admin-counts"><span>{data.members.length} / {data.account.seatLimit} seats</span><span>{data.projects.length} projects</span></div>}
    </div>
    {error && <p className="admin-message error" role="alert">{error}</p>}
    {message && <p className="admin-message" role="status">{message}</p>}
    {data && <>
      <section className="admin-section template-section">
        <div><div className="eyebrow">SUBSCRIPTION</div><h2>{data.account.planKey.replaceAll('_', ' ')}</h2><p>Status: {data.account.subscriptionStatus} · Expires {dateLabel(data.account.periodEnd)}</p></div>
        <div className="template-actions"><button className="secondary" disabled={busy} onClick={manageSubscription}>Manage subscription</button></div>
      </section>

      <section className="admin-section">
        <div className="admin-section-heading"><div><div className="eyebrow">COMPANY DETAILS</div><h2>Account information</h2></div></div>
        <form className="company-details-form" onSubmit={saveCompany}>
          <label className="field"><span>Company name</span><input value={companyName} maxLength={200} required onChange={(event) => setCompanyName(event.target.value)} /></label>
          <label className="field"><span>Company address</span><textarea rows={3} maxLength={1000} value={companyAddress} onChange={(event) => setCompanyAddress(event.target.value)} /></label>
          <button className="primary" disabled={busy}>Save company details</button>
        </form>
      </section>

      <section className="admin-section">
        <div className="admin-section-heading"><div><div className="eyebrow">SEAT ALLOCATION</div><h2>Company users</h2><p>Invite a colleague by email. Share their single-use invitation link; the invited person must sign in with that email to accept.</p></div></div>
        <form className="company-member-form" onSubmit={addMember}>
          <label className="field"><span>Colleague email</span><input type="email" required value={memberEmail} onChange={(event) => setMemberEmail(event.target.value)} /></label>
          <button className="primary" disabled={busy || data.members.length >= data.account.seatLimit}>Create invitation</button>
        </form>
        {invitationLink && <div className="company-invitation"><label className="field"><span>Share this invitation link (expires in 7 days)</span><input readOnly value={invitationLink} /></label><button className="secondary" onClick={() => { void navigator.clipboard.writeText(invitationLink).then(() => setMessage('Invitation link copied.')).catch(() => setError('Unable to access the clipboard; select and copy the link manually.')) }}>Copy invitation</button></div>}
        <div className="admin-table-wrap"><table className="admin-table">
          <thead><tr><th>User</th><th>Company role</th><th>Joined</th><th>Actions</th></tr></thead>
          <tbody>{data.members.map((member) => <tr key={member.id}>
            <td><strong>{member.name}</strong><span>{member.email}</span></td>
            <td>{member.role}</td><td>{dateLabel(member.joinedAt)}</td>
            <td>{member.role === 'member' && <button className="admin-action danger" disabled={busy} onClick={() => removeMember(member)}>Remove seat</button>}</td>
          </tr>)}</tbody>
        </table></div>
      </section>

      <section className="admin-section template-section">
        <div><div className="eyebrow">DOCUMENT GENERATION</div><h2>Company Word template</h2><p>{data.account.templateUpdatedAt ? `Last replaced ${dateLabel(data.account.templateUpdatedAt)}. This takes precedence over the administrator's default template for this company's exports.` : 'No company template set. Exports use the administrator-managed default template.'}</p></div>
        <div className="template-actions">
          <label className="secondary template-upload">Replace company template<input type="file" accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document" disabled={busy} onChange={(event) => { uploadTemplate(event.target.files?.[0]); event.currentTarget.value = '' }} /></label>
          {data.account.templateUpdatedAt && <button className="secondary" disabled={busy} onClick={downloadTemplate}>Download company template</button>}
          <span>Word .docx, maximum 10 MB.</span>
        </div>
      </section>

      <section className="admin-section">
        <div className="admin-section-heading"><div><div className="eyebrow">COMPANY PROJECTS</div><h2>Projects</h2><p>Projects are visible only to this company and its moderator.</p></div></div>
        <div className="admin-table-wrap"><table className="admin-table">
          <thead><tr><th>Project</th><th>Owner</th><th>Updated</th><th>Step</th></tr></thead>
          <tbody>{data.projects.map((project) => <tr key={project.id}><td><strong>{project.name}</strong></td><td><strong>{project.userName}</strong><span>{project.userEmail}</span></td><td>{dateLabel(project.updatedAt)}</td><td>{project.step + 1}</td></tr>)}</tbody>
        </table></div>
        {!data.projects.length && <p className="admin-empty">No company projects yet.</p>}
      </section>
    </>}
  </main>
}
