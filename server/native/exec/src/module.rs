//! Reads what an ES module imports, exports and has as tagged templates, without running it.

use std::convert::Infallible;
use std::ops::ControlFlow;

use boa_ast::declaration::{ImportDeclaration, ImportKind};
use boa_ast::expression::{Expression, TaggedTemplate};
use boa_ast::scope::Scope;
use boa_ast::visitor::{VisitWith, Visitor};
use boa_ast::Spanned;
use boa_interner::{Interner, Sym};
use boa_parser::{Parser, Source};
use serde_json::{json, Value};

fn text(interner: &Interner, sym: Sym) -> String {
    interner.resolve_expect(sym).to_string()
}

struct Reader<'a> {
    interner: &'a Interner,
    imports: Vec<Value>,
    templates: Vec<Value>,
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
        self.imports.push(json!({
            "specifier": text(self.interner, node.specifier().sym()),
            "names": names,
        }));
        ControlFlow::Continue(())
    }

    fn visit_tagged_template(&mut self, node: &'ast TaggedTemplate) -> ControlFlow<Self::BreakTy> {
        if let Expression::Identifier(tag) = node.tag() {
            let mut lines = vec![node.tag().span().end().line_number()];
            lines.extend(node.exprs().iter().map(|e| e.span().end().line_number()));
            let strings: Vec<_> =
                node.raws().iter().map(|raw| text(self.interner, *raw)).collect();
            self.templates.push(json!({
                "tag": text(self.interner, tag.sym()),
                "strings": strings,
                "lines": lines,
            }));
        }
        node.visit_with(self)
    }
}

/// The `JsModule` of `index.d.ts`, or what is wrong with the syntax.
pub fn parse(source: &str) -> Result<Value, String> {
    let mut interner = Interner::default();
    let module = Parser::new(Source::from_bytes(source))
        .parse_module(&Scope::new_global(), &mut interner)
        .map_err(|error| error.to_string())?;
    let mut reader = Reader {
        interner: &interner,
        imports: Vec::new(),
        templates: Vec::new(),
    };
    let _ = reader.visit_module(&module);
    let (imports, templates) = (reader.imports, reader.templates);
    let exports: Vec<_> = module
        .items()
        .exported_names()
        .into_iter()
        .map(|name| text(&interner, name))
        .collect();
    Ok(json!({ "imports": imports, "exports": exports, "templates": templates }))
}
