import { list, p, placeholder, type LegalDocument, type LegalSection } from '@/features/legal/legalDocument';
import { LEGAL_ENTITY } from '@/features/legal/legalEntity';
import { features } from '@/lib/features';

/**
 * The Children's Privacy Notice, as data. A DRAFT: counsel has not reviewed
 * it, and its first block says so on the page.
 *
 * It explains how Cleffy treats children under 13: they cannot have accounts,
 * and a teacher may still use Cleffy with them on the teacher's own screen.
 * It must never claim COPPA compliance (childrenNotice.test.ts scans every
 * document for that).
 *
 * The "Opening a shared score by link" section and the link-guest retention wording appear only while VITE_FEATURE_SHARE_V2 is on
 * (src/lib/features.ts), like the AI sections of the Privacy Policy: the
 * notice covers what this build does. The lesson-call item and its
 * placeholder appear only while VITE_FEATURE_LESSON_CALL is on.
 */

const { brand, name, legalForm, postalAddress, emails } = LEGAL_ENTITY;

const shareLinkSections: LegalSection[] = features.shareV2
    ? [
          {
              id: 'opening-by-link',
              heading: 'Opening a shared score by link',
              blocks: [
                  p(
                      `Anyone with a score’s link, a young student included, can open it without an account and without confirming they are 16 or older. Viewing a score this way:`,
                  ),
                  list(
                      `collects nothing from the person viewing, sets nothing on their device and leaves no record about them in ${brand}’s database;`,
                      'means our hosting providers, Vercel and Supabase, process the viewer’s IP address, only to deliver the page and keep it secure; Vercel’s logs keep it for about 1 hour and Supabase’s for about 7 days;',
                      'shows the score’s owner only an anonymous count of how many people are viewing;',
                      'is never used to contact anyone, to show advertising or to build a profile.',
                  ),
                  p(
                      'If the owner lets people edit through the link, a guest who edits may type a name. We suggest a first name or nickname, and it is optional. The name and the guest’s markings are kept in a temporary guest profile, which is deleted after a period without use that the owner chooses, between 7 and 90 days (30 days by default). The markings stay on the score.',
                  ),
                  p(
                      `A parent or guardian can ask us to delete a guest profile, or anything else about their child, at ${emails.privacy}.`,
                  ),
                  placeholder(
                      'Counsel: link guests skip the 16+ confirmation. Confirm the internal-operations exception and a general-audience reading with an optional nickname hold.',
                  ),
              ],
          },
      ]
    : [];

export const CHILDREN_NOTICE: LegalDocument = {
    id: 'children',
    title: 'Children’s Privacy Notice',
    shortTitle: 'Children’s privacy',
    summary: `How ${name} treats information about children under 13, and how teachers can use ${brand} with younger students.`,
    sections: [
        {
            id: 'who-we-are',
            heading: 'Who we are',
            blocks: [
                placeholder('DRAFT — awaiting legal review. Not in effect.'),
                p(
                    `${brand} is run by ${name}, ${legalForm}, ${postalAddress}. You can reach us at ${emails.privacy} about children’s privacy, or at ${emails.support} for anything else.`,
                ),
                placeholder('Phone number — Max to supply'),
            ],
        },
        {
            id: 'no-accounts',
            heading: 'Children under 13 don’t have Cleffy accounts',
            blocks: [
                list(
                    features.shareV2
                        ? 'Anyone who creates an account themselves confirms they are 16 or older when they sign up.'
                        : 'Anyone who creates an account themselves, or joins a shared score as a guest through a share link, confirms they are 16 or older when they sign up or join.',
                    'A teacher who creates a student account confirms that the student meets the minimum age for the student’s country.',
                    ...(features.lessonCall
                        ? [
                              'A teacher can start a lesson call only with a signed-in student on their list, and calls are not recorded.',
                          ]
                        : []),
                ),
                ...(features.lessonCall
                    ? [
                          placeholder(
                              'Counsel to confirm the lesson-call wording: video calls a teacher starts with one signed-in student on their list, not recorded.',
                          ),
                      ]
                    : []),
            ],
        },
        {
            id: 'teacher-screen',
            heading: 'Using Cleffy with a young student on the teacher’s own screen',
            blocks: [
                p(
                    `A teacher may use ${brand} in lessons with a student under the minimum age by showing a score on the teacher’s own device. The student does not sign in or type anything, and ${brand} collects nothing from the student.`,
                ),
            ],
        },
        ...shareLinkSections,
        {
            id: 'retention',
            heading: 'How long we keep information',
            blocks: [
                p(
                    features.shareV2
                        ? `Children under 13 do not have accounts, so ${brand} holds information about them only if one edits a shared score as a link guest. That guest profile, with the optional name and the guest’s markings, is deleted after the period without use the owner chooses, between 7 and 90 days. A parent or guardian can ask us to delete it sooner at ${emails.privacy}. If we learn that we hold anything else collected from a child under 13, we delete it. How long we keep everyone else’s information is set out in our Privacy Policy.`
                        : `Because children under 13 do not have accounts, ${brand} does not hold their information. If we learn that we hold some anyway, we delete it. How long we keep everyone else’s information is set out in our Privacy Policy.`,
                ),
            ],
        },
        {
            id: 'parents',
            heading: 'Parents',
            blocks: [
                p(
                    `If you are a parent or guardian and think your child under 13 has given us information, write to ${emails.privacy}. We delete anything we learn was collected from a child under 13.`,
                ),
            ],
        },
        {
            id: 'status',
            heading: 'Status of this notice',
            blocks: [
                placeholder(
                    'Counsel to confirm the internal-operations basis (16 CFR 312.5(c)(7)) and the notice contents (312.4(d)).',
                ),
            ],
        },
    ],
};
