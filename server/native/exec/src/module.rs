//! Reads what an ES module imports, exports and has as tagged templates, without running it.

use std::convert::Infallible;
use std::ops::ControlFlow;

use boa_engine::ast::declaration::{ImportDeclaration, ImportKind};
use boa_engine::ast::expression::{Expression, TaggedTemplate};
use boa_engine::ast::scope::Scope;
use boa_engine::ast::visitor::{VisitWith, Visitor};
use boa_engine::ast::Spanned;
use boa_engine::interner::{Interner, Sym};
use boa_engine::parser::{Parser, Source};
use napi::bindgen_prelude::*;
use napi_derive::napi;

#[napi(object)]
pub struct JsModuleImport {
    pub specifier: String,
    pub names: Vec<String>,
}

#[napi(object)]
pub struct JsModuleTemplate {
    pub tag: String,
    pub strings: Vec<String>,
    pub lines: Vec<u32>,
}

#[napi(object)]
pub struct JsModule {
    pub imports: Vec<JsModuleImport>,
    pub exports: Vec<String>,
    pub templates: Vec<JsModuleTemplate>,
}

fn text(interner: &Interner, sym: Sym) -> String {
    interner.resolve_expect(sym).to_string()
}

struct Reader<'a> {
    interner: &'a Interner,
    imports: Vec<JsModuleImport>,
    templates: Vec<JsModuleTemplate>,
}

impl<'ast> Visitor<'ast> for Reader<'_> {
    type BreakTy = Infallible;

    fn visit_import_declaration(
        &mut self,
        node: &'ast ImportDeclaration,
    ) -> ControlFlow<Self::BreakTy> {
        let mut names = Vec::new();
        if node.default().is_some() {
            names.push("default".to_string());
        }
        if let ImportKind::Named { names: specifiers } = node.kind() {
            for specifier in specifiers {
                names.push(text(self.interner, specifier.export_name()));
            }
        }
        self.imports.push(JsModuleImport {
            specifier: text(self.interner, node.specifier().sym()),
            names,
        });
        ControlFlow::Continue(())
    }

    fn visit_tagged_template(&mut self, node: &'ast TaggedTemplate) -> ControlFlow<Self::BreakTy> {
        if let Expression::Identifier(tag) = node.tag() {
            let mut lines = vec![node.tag().span().end().line_number()];
            lines.extend(node.exprs().iter().map(|e| e.span().end().line_number()));
            self.templates.push(JsModuleTemplate {
                tag: text(self.interner, tag.sym()),
                strings: node
                    .raws()
                    .iter()
                    .map(|raw| text(self.interner, *raw))
                    .collect(),
                lines,
            });
        }
        node.visit_with(self)
    }
}

#[napi]
pub fn parse_js_module(source: String) -> Result<JsModule> {
    let mut interner = Interner::default();
    let module = Parser::new(Source::from_bytes(&source))
        .parse_module(&Scope::new_global(), &mut interner)
        .map_err(|error| Error::from_reason(error.to_string()))?;
    let mut reader = Reader {
        interner: &interner,
        imports: Vec::new(),
        templates: Vec::new(),
    };
    let _ = reader.visit_module(&module);
    let (imports, templates) = (reader.imports, reader.templates);
    Ok(JsModule {
        imports,
        templates,
        exports: module
            .items()
            .exported_names()
            .into_iter()
            .map(|name| text(&interner, name))
            .collect(),
    })
}
